# Hashimoto & Hypothyroidism Levothyroxine Dosing Engine

A precision pharmacokinetic/pharmacodynamic (PK/PD) dosing calculator and longitudinal titration tracking dashboard for Levothyroxine (LT4) replacement therapy. Designed for patients with primary hypothyroidism, Hashimoto's Thyroiditis, and post-thyroidectomy conditions.

---

## 🔬 Overview & Clinical Rationale

Standard empirical weight-based guidelines (e.g., $1.6\ \mu\text{g/kg/day}$) frequently fail due to high inter-individual variability in gut absorption, residual endogenous thyroid function, thyroid hormone clearance rates, and variations in body composition (adipose tissue vs. lean mass).

This platform bridges clinical endocrinology and computational pharmacometrics by combining:
1. **A Coupled Steady-State HPT-Axis PK Model** driven by Lean Body Mass (DEXA or Lee 2017 waist-circumference equations), TSH-stimulated endogenous secretion (Dietrich SPINA-GT), and state-dependent T4 clearance (Nicoloff effect).
2. **An Individualizable Pituitary-Thyroid PD Model** (saturated Goede–Leow log-linear exponential) that learns each patient's personal $\text{fT4}$ setpoint ($f_{\text{set}}$).
3. **Bayesian Maximum A Posteriori (MAP) Fitting** in log-TSH space using a safeguarded Levenberg–Marquardt (damped Gauss–Newton) optimizer.
4. **Exact Closed-Form Dose Inversion** calculating the quantized daily dose ($\mu\text{g/day}$) required to reach a clinician's specific target TSH while accounting for endogenous down-regulation.

---

## 📐 Mathematical & Pharmacological Engine

### 1. Coupled Steady-State Pharmacokinetics (PK) & Endogenous Feedback
At steady state ($\approx 6\text{–}8$ weeks of stable dosing, representing $\sim 5 \times$ the elimination half-life of T4), circulating free thyroxine ($\text{fT4}$) and TSH satisfy the coupled mass-balance equation:

$$\frac{k_{e,\text{eff}}(\text{fT4}) \cdot V_d}{\alpha} \cdot \text{fT4} = \eta \cdot D + G_T \cdot \frac{\text{TSH}}{D_T + \text{TSH}}$$

Where:
- $D$: Daily oral levothyroxine dose ($\mu\text{g/day}$).
- $\eta$: Patient-specific gut bioavailability / absorption fraction ($\text{prior} = 0.80 \pm 0.15$, bounded to $[0.20, 1.00]$).
- $G_T$: Maximum TSH-stimulated endogenous T4 secretory capacity ($\mu\text{g/day}$, scaled to LBM) with Michaelis–Menten half-maximal TSH constant $D_T = 2.75\ \mu\text{IU/mL}$ (Dietrich SPINA-GT):
  - **Intact gland**: Prior $1.15 \times \text{LBM}$ (Hashimoto's) or $1.45 \times \text{LBM}$ (non-autoimmune)
  - **Partial resection / lobectomy**: Prior $0.45 \times \text{LBM}$
  - **Total thyroidectomy**: Strictly locked to $G_T = 0$
- $k_e$: Euthyroid first-order elimination rate constant ($\text{day}^{-1}$, log-normal prior centered at $0.10\ \text{day}^{-1}$ with $\sim 20\%$ CV and mild age adjustment above age 60), modulated by thyroid state via $k_{e,\text{eff}}(\text{fT4}) = k_e \cdot \text{clamp}(1 + 0.35 \cdot (\text{fT4} - f_{\text{set}})/f_{\text{set}}, 0.65, 1.50)$ (Nicoloff effect).
- $V_d = 0.17\ \text{L/kg} \times W_{LBM}$: Apparent distribution volume derived from Lean Body Mass.
- $\alpha = 0.0125\ \text{ng/dL per }(\mu\text{g/L})$: Free-T4 scaling factor calibrated to $\sim 2.1\text{–}2.2\ \mu\text{g/kg LBM}$ full replacement in athyreotic adults (Santini et al., 2005).

### 2. Pharmacodynamics (PD): Individualizable Pituitary TSH Secretion
Pituitary suppression follows a saturated Goede–Leow exponential curve anchored at each patient's personal euthyroid $\text{fT4}$ setpoint $f_{\text{set}}$ (defined at $\text{TSH} = 1.5\ \mu\text{IU/mL}$):

$$\text{TSH}_{ss}(\text{fT4}) = \frac{\text{TSH}_{max}}{1 + K_0 \cdot \exp\big(\varphi \cdot (\text{fT4} - f_{\text{set}})\big)}, \quad K_0 = \frac{\text{TSH}_{max}}{1.5} - 1$$

- $\text{TSH}_{max} = 150.0\ \mu\text{IU/mL}$: Pituitary secretory ceiling in severe overt hypothyroidism.
- $\varphi = 4.5\ (\text{ng/dL})^{-1}$: Steep log-linear pituitary suppression slope.
- $f_{\text{set}}$: Fitted per-patient euthyroid $\text{fT4}$ setpoint ($\text{prior} = 1.25 \pm 0.18\ \text{ng/dL}$), automatically accommodating individual HPT setpoints and lab assay offsets.

### 3. Bayesian MAP Parameter Identification
Given $N$ historical titration cycles $[(D_1, y_1), \dots, (D_N, y_N)]$, the parameter vector $\theta = [\eta, \ln k_e, f_{\text{set}}, (G_T)]$ minimizes the negative log-posterior in **log-TSH** and $\text{fT4}$ space via a safeguarded **Levenberg–Marquardt** optimizer:

$$J(\theta) = \frac{1}{2} \sum_{i=1}^{N} w_i \left[ \left(\frac{\ln \text{TSH}_i - \ln \widehat{\text{TSH}}_i}{\sigma_{\ln\text{TSH}}}\right)^2 + \left(\frac{\text{fT4}_i - \widehat{\text{fT4}}_i}{\sigma_{\text{fT4}}}\right)^2 \right] + \frac{1}{2} \sum_{j} \left(\frac{z_j - z_{\text{prior}, j}}{\sigma_j}\right)^2$$

- Clinical noise sigmas (Andersen et al., 2002): $\sigma_{\ln\text{TSH}} = 0.15$ ($\sim 15\%$ relative SD), $\sigma_{\text{fT4}} = 0.10\ \text{ng/dL}$.
- Mild recency weighting $w_i$ applies to intact Hashimoto's logs spanning $> 6$ months.

### 4. Exact Closed-Form Dose Inversion
With the updated parameter vector $\hat{\theta}$, the personal target $\text{fT4}$ is inverted from the clinician's target TSH:

$$\text{fT4}_{target} = f_{\text{set}} + \frac{1}{\varphi} \ln\left(\frac{\text{TSH}_{max} / \text{TSH}_{target} - 1}{K_0}\right)$$

The exact continuous required dose $D^*$ is solved directly at the target equilibrium (accounting for native thyroid down-regulation at $\text{TSH}_{target}$):

$$D^* = \frac{\frac{k_{e,\text{eff}}(\text{fT4}_{target}) \cdot V_d}{\alpha} \cdot \text{fT4}_{target} - G_T \cdot \frac{\text{TSH}_{target}}{D_T + \text{TSH}_{target}}}{\eta}$$

The continuous solution is quantized to commercially available pharmacy tablet steps ($12.5\ \mu\text{g}$) and clamped within safe clinical guardrails ($0 - 300\ \mu\text{g/day}$).

---

## ✨ Features

- **👤 Comprehensive Patient Profile**:
  - Baseline demographics, biological sex, birth year, height.
  - Granular thyroid status (`intact`, `partial_resection`, `total_thyroidectomy`).
  - Hashimoto's diagnosis and cardiac risk flags.
  - Customizable target TSH level (e.g., $1.0 - 2.0\ \mu\text{IU/mL}$).

- **📋 Longitudinal Lab History & Body Composition**:
  - Track serial blood tests: Date, Weight, TSH, Free T4, Free T3, Anti-TPO, and Anti-Tg.
  - Lean Body Mass (LBM) estimation via:
    - Direct DEXA scan input.
    - Lee et al. (2017, NHANES DXA-validated) anthropometric waist, height, weight, and age equation.
    - Boer (1984) height/weight fallback and $75\%$ total body weight safety fallback (clamped $[40\%, 95\%]$).
  - Strict **one-entry-per-day** clinical constraint to eliminate conflicting steady-state assumptions.

- **⚡ Synchronized 1-to-1 Optimization Pipeline**:
  - Each lab record corresponds to exactly one computational titration run.
  - Editing or deleting a lab log automatically updates or cleans up its associated calculation run, preventing orphan states.

- **🧮 Precision Titration Calculator**:
  - Evaluates all historical cycles simultaneously.
  - Outputs recommended daily dose, estimated LBM, physiological clearance rate ($CL$ in L/day), predicted steady-state TSH, and objective fit value.

- **📖 Built-in "How It Works" Technical Manual**:
  - Interactive, in-app documentation tab with complete mathematical equations, parameter priors, gradient descent mechanics, and clinical safety limitations.

- **🔒 Enterprise Security & Multi-Tenancy**:
  - Built on Supabase Authentication and PostgreSQL with Row Level Security (RLS) policies ensuring users can only read and modify their own medical records.

---

## 🛠️ Tech Stack

- **Framework**: [Next.js 16 (App Router)](https://nextjs.org/)
- **UI & Logic**: [React 19](https://react.dev/), [TypeScript 5](https://www.typescriptlang.org/)
- **Styling**: [Tailwind CSS v4](https://tailwindcss.com/)
- **Backend & Database**: [Supabase](https://supabase.com/) (PostgreSQL + Auth + Row Level Security)

---

## 📁 Repository Structure

```
├── app/
│   ├── dashboard/
│   │   ├── DashboardClient.tsx    # Interactive multi-tab clinical dashboard
│   │   └── page.tsx               # Server-side auth check & dashboard entry
│   ├── login/
│   │   └── page.tsx               # Authentication page (Sign in / Sign up)
│   ├── globals.css                # Tailwind CSS v4 styling rules
│   ├── layout.tsx                 # Root application layout
│   └── page.tsx                   # Root redirect logic
├── lib/
│   ├── engine/
│   │   ├── solver.ts              # Analytical PK/PD solver & Bayesian MAP optimizer
│   │   └── types.ts               # Core domain models & TypeScript schemas
│   └── supabase/
│       ├── client.ts              # Browser Supabase client
│       └── server.ts              # Server-side SSR Supabase client
├── supabase/
│   └── migrations/
│       └── 01_initial_schema.sql  # Database tables (profiles, lab_logs) & RLS policies
├── package.json                   # Project dependencies and scripts
└── tsconfig.json                  # TypeScript configuration
```

---

## 🚀 Getting Started

### Prerequisites
- [Node.js](https://nodejs.org/) (v18.17+ or v20+ recommended)
- A [Supabase](https://supabase.com/) project

### 1. Clone the Repository
```bash
git clone https://github.com/SALAMEHN/Hashimoto-LevoThyroxine-DosingEngine.git
cd Hashimoto-LevoThyroxine-DosingEngine
```

### 2. Install Dependencies
```bash
npm install
```

### 3. Configure Database Schema
In your Supabase project dashboard, navigate to the **SQL Editor** and run the contents of:
[`supabase/migrations/01_initial_schema.sql`](file:///supabase/migrations/01_initial_schema.sql)

This creates:
- `public.profiles`: Stores patient clinical profile and thyroid status.
- `public.lab_logs`: Stores serial laboratory test observations and doses.
- Row Level Security (RLS) policies linked to `auth.users`.

### 4. Set Up Environment Variables
Create a `.env.local` file in the project root:

```env
NEXT_PUBLIC_SUPABASE_URL=https://your-project-id.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-public-key
```

### 5. Run Development Server
```bash
npm run dev
```
Open [http://localhost:3000](http://localhost:3000) in your browser.

---

## ⚠️ Clinical Disclaimer

> **IMPORTANT**: This software is intended strictly for educational, informational, and pharmacometric research purposes. It is **not** a certified medical device and does not constitute medical advice or diagnostic software.
> 
> Levothyroxine dosing in clinical practice must account for individual gastrointestinal absorption disorders (e.g., Celiac disease, atrophic gastritis), concurrent medications (e.g., calcium, iron, PPIs), pregnancy, cardiac disease, and physician assessment. Always consult a qualified endocrinologist or licensed medical professional before adjusting any prescription medication.
