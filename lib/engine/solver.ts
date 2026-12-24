import type { PatientProfile, LabRecord, EstimationResult, FittedParameters } from './types'

// ─── Clinically Grounded Steady-State HPT-Axis PK/PD Constants ───────────────
//
// 1. Coupled Steady-State PK with TSH-Dependent Endogenous Feedback (SPINA-GT):
//
//      (k_e,eff(fT4) · V_d / α) · fT4 = η · D + G_T · TSH / (D_T + TSH)
//
//    • V_d = 0.17 L/kg × W_LBM  (~9.4 L for 55 kg LBM, ~12.8 L for 75 kg LBM;
//      consistent with Oppenheimer / Dietrich V_d ≈ 10 L for an average adult).
//    • α = 0.0125 ng/dL per (mcg/L)  — converts raw total T4 concentration
//      (mcg/L) to free T4 (ng/dL), calibrated to Santini et al. (2005) and ATA
//      guidelines (~2.1–2.2 mcg/kg LBM full replacement for athyreotic adults).
//    • D_T = 2.75 µIU/mL  — Dietrich (SPINA-GT) Michaelis–Menten half-maximal
//      TSH stimulation constant for native thyroid T4 secretion. When TSH drops
//      on levothyroxine, endogenous secretion S_end(TSH) naturally down-regulates.
//    • k_e,eff(fT4) = k_e · clamp(1 + κ · (fT4 − f_set) / f_set, 0.65, 1.50)
//      with κ = 0.35 — captures Nicoloff et al. (1972) state-dependent T4
//      clearance (slower turnover in hypothyroidism, faster as euthyroidism
//      is restored).
//
// 2. Individualizable Pituitary PD Model (Saturated Goede–Leow Exponential):
//
//      TSH(fT4) = TSH_max / (1 + K_0 · exp(φ · (fT4 − f_set)))
//
//    where K_0 = TSH_max / TSH_ref − 1 (with TSH_ref = 1.5 µIU/mL).
//    • Reduces to the Goede–Leow / Hoermann log-linear curve TSH ∝ exp(−φ·fT4)
//      across the euthyroid, subclinical, and hyperthyroid ranges, while
//      saturating smoothly toward TSH_max = 150 µIU/mL in severe hypothyroidism.
//    • φ = 4.5 (ng/dL)⁻¹ captures steep human pituitary feedback sensitivity.
//    • f_set (ng/dL) is fitted per patient (prior 1.25 ± 0.18 ng/dL), allowing
//      both individual HPT setpoints and inter-assay fT4 offsets to be learned.
//
const ALPHA          = 0.0125 // ng/dL per (mcg/L) free-T4 scaling factor
const VD_PER_KG_LBM  = 0.17   // L/kg LBM apparent distribution volume
const TSH_MAX        = 150.0  // µIU/mL ceiling in severe overt hypothyroidism
const TSH_REF        = 1.5    // µIU/mL reference TSH anchoring f_set
const K0             = TSH_MAX / TSH_REF - 1 // 99.0
const PHI            = 4.5    // (ng/dL)⁻¹ log-linear pituitary suppression slope
const DT_TSH         = 2.75   // µIU/mL half-maximal TSH stimulation constant (SPINA-GT)
const KAPPA_CL       = 0.35   // State-dependent clearance slope (Nicoloff effect)

// ─── Bayesian MAP Likelihood & Prior Uncertainties ───────────────────────────
// Noise sigmas reflect Andersen et al. (2002) biological + analytical variation:
const SIGMA_LN_TSH = 0.15 // ~15 % relative TSH SD (log-normal scale)
const SIGMA_FT4    = 0.10 // 0.10 ng/dL (~8 % CV)

// Population parameter priors (unconditional or scaled by LBM/age below):
const ETA_PRIOR       = 0.80 // 80 % fasting oral LT4 bioavailability
const SIGMA_ETA       = 0.15 // absorption prior SD
const KE_PRIOR_BASE   = 0.10 // day⁻¹ euthyroid baseline (t½ ≈ 6.9 days)
const SIGMA_LN_KE     = 0.20 // ~20 % inter-individual CV in euthyroid clearance
const FSET_PRIOR      = 1.25 // ng/dL mid-normal euthyroid fT4 at TSH = 1.5
const SIGMA_FSET      = 0.18 // individual setpoint + assay SD (ng/dL)

// Sanity threshold above which entered Free T4 is almost certainly pmol/L (not ng/dL)
const MAX_PLAUSIBLE_FT4_NG_DL = 7.5
const PMOL_PER_NG_DL          = 12.87

const LM_MAX_ITER     = 100
const LM_MAX_ATTEMPTS = 15

// ─── Anthropometric Helpers ──────────────────────────────────────────────────

function computeAgeYears(recordDate: string, birthYear: number): number {
    const parsedYear = new Date(recordDate).getUTCFullYear()
    const refYear = Number.isFinite(parsedYear) ? parsedYear : new Date().getUTCFullYear()
    const rawAge = refYear - birthYear
    if (!Number.isFinite(rawAge)) return 40
    return Math.max(18, Math.min(100, rawAge))
}

/**
 * Computes Lean Body Mass (kg) for a single lab record:
 *   1. Direct DEXA LBM when selected and positive.
 *   2. Lee et al. (2017, NHANES DXA-validated) anthropometric equation when
 *      waist circumference and height are available (actually incorporates waistCm
 *      and age alongside weight and height).
 *   3. Boer (1984) weight + height fallback when waist is unavailable.
 *   4. 75 % of total body weight fallback when height is unavailable.
 * Clamped to [40 %, 95 %] of total body weight as a physiological guard.
 */
export function computeLbm(
    record: LabRecord & { antiTpo?: number; antiTg?: number },
    patient: PatientProfile
): number {
    const w = record.weightKg
    let lbm = w * 0.75

    if (record.lbmMethod === 'dexa' && record.dexaLbmKg && record.dexaLbmKg > 0) {
        lbm = record.dexaLbmKg
    } else if (
        record.lbmMethod === 'waist' &&
        record.waistCm && record.waistCm > 0 &&
        patient.heightCm && patient.heightCm > 0
    ) {
        const age = computeAgeYears(record.date, patient.birthYear)
        // Lee et al. (2017) Br J Nutr / NHANES (R² = 0.91 men, 0.85 women)
        lbm = patient.sex === 'male'
            ? 19.363 + 0.001 * age + 0.064 * patient.heightCm + 0.756 * w - 0.366 * record.waistCm
            : -10.683 - 0.039 * age + 0.186 * patient.heightCm + 0.383 * w - 0.043 * record.waistCm
    } else if (patient.heightCm && patient.heightCm > 0) {
        // Boer (1984) weight + height fallback
        lbm = patient.sex === 'male'
            ? 0.407 * w + 0.267 * patient.heightCm - 19.2
            : 0.252 * w + 0.473 * patient.heightCm - 48.3
    }

    return Math.max(w * 0.4, Math.min(lbm, w * 0.95))
}

// ─── Coupled HPT-Axis PK/PD Equations ────────────────────────────────────────

/**
 * State-dependent T4 clearance multiplier (Nicoloff et al., 1972):
 * Clearance slows in hypothyroidism and accelerates toward hyperthyroidism.
 */
function keStateMultiplier(ft4: number, fSet: number): number {
    const rel = (ft4 - fSet) / Math.max(fSet, 0.3)
    return Math.max(0.65, Math.min(1.50, 1 + KAPPA_CL * rel))
}

/**
 * Steady-state TSH (µIU/mL) from free T4 (ng/dL) using the saturated
 * Goede–Leow exponential pituitary response curve.
 */
export function tshSteady(ft4: number, fSet: number = FSET_PRIOR): number {
    const exponent = Math.max(-50, Math.min(50, PHI * (ft4 - fSet)))
    return TSH_MAX / (1 + K0 * Math.exp(exponent))
}

/**
 * Exact inverse of tshSteady(): target free T4 (ng/dL) for a desired TSH (µIU/mL).
 */
function ft4FromTsh(tsh: number, fSet: number): number {
    const tClamped = Math.max(1e-4, Math.min(tsh, TSH_MAX - 1e-4))
    const ratio = (TSH_MAX / tClamped - 1) / K0
    return Math.max(0.05, fSet + Math.log(ratio) / PHI)
}

/**
 * Endogenous thyroid T4 secretion S_end(TSH) (mcg/day) governed by
 * Michaelis–Menten TSH stimulation (Dietrich SPINA-GT).
 */
function endogenousT4AtTsh(tsh: number, gT: number): number {
    if (gT <= 0) return 0
    const tSafe = Math.max(tsh, 0)
    return gT * (tSafe / (DT_TSH + tSafe))
}

/**
 * Solves the unique coupled steady-state equilibrium (fT4_ss, TSH_ss) for a
 * given daily oral dose D (mcg/day) and parameter vector (eta, gT, ke, fSet):
 *
 *   H(f) = (k_e · keMult(f) · V_d / α) · f − G_T · TSH(f) / (D_T + TSH(f)) − η · D = 0
 *
 * Because the clearance term is strictly increasing in f and S_end(TSH(f)) is
 * strictly decreasing in f, H(f) is strictly monotonically increasing on (0, ∞)
 * and has a unique root solved to machine precision by safeguarded bisection.
 */
export function solveSteadyState(
    D: number,
    eta: number,
    gT: number,
    ke: number,
    fSet: number,
    vd: number
): { ft4: number; tsh: number } {
    const exogenousFlux = Math.max(0, eta * D)
    const glandCap = Math.max(0, gT)

    if (exogenousFlux <= 0 && glandCap <= 0) {
        const floorFt4 = 0.05
        return { ft4: floorFt4, tsh: tshSteady(floorFt4, fSet) }
    }

    const residual = (f: number): number => {
        const t = tshSteady(f, fSet)
        const sEnd = endogenousT4AtTsh(t, glandCap)
        const clEff = ke * keStateMultiplier(f, fSet) * vd
        return (clEff / ALPHA) * f - sEnd - exogenousFlux
    }

    let lo = 1e-4
    let hi = Math.max(
        2.5,
        (ALPHA * (exogenousFlux + glandCap)) / Math.max(0.65 * ke * vd, 1e-6) + 0.5
    )

    if (residual(lo) >= 0) {
        return { ft4: lo, tsh: tshSteady(lo, fSet) }
    }
    while (residual(hi) < 0 && hi < 100) {
        hi *= 2
    }

    for (let iter = 0; iter < 64; iter++) {
        const mid = 0.5 * (lo + hi)
        const val = residual(mid)
        if (Math.abs(val) < 1e-11 || hi - lo < 1e-10) {
            return { ft4: mid, tsh: tshSteady(mid, fSet) }
        }
        if (val < 0) {
            lo = mid
        } else {
            hi = mid
        }
    }

    const ft4 = 0.5 * (lo + hi)
    return { ft4, tsh: tshSteady(ft4, fSet) }
}

// ─── Small Dense Linear Solver (Gaussian Elimination with Partial Pivoting) ──

function solveLinearSystem(A: number[][], b: number[]): number[] | null {
    const n = b.length
    const M = A.map((row, i) => [...row, b[i]])

    for (let col = 0; col < n; col++) {
        let pivot = col
        for (let r = col + 1; r < n; r++) {
            if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) {
                pivot = r
            }
        }
        if (pivot !== col) {
            const tmp = M[col]
            M[col] = M[pivot]
            M[pivot] = tmp
        }
        if (Math.abs(M[col][col]) < 1e-14) {
            return null
        }
        for (let r = col + 1; r < n; r++) {
            const factor = M[r][col] / M[col][col]
            for (let c = col; c <= n; c++) {
                M[r][c] -= factor * M[col][c]
            }
        }
    }

    const x = new Array<number>(n).fill(0)
    for (let r = n - 1; r >= 0; r--) {
        let sum = M[r][n]
        for (let c = r + 1; c < n; c++) {
            sum -= M[r][c] * x[c]
        }
        x[r] = sum / M[r][r]
    }
    return x
}

// ─── Public API ───────────────────────────────────────────────────────────────

interface PreparedCycle {
    date: string
    D: number
    tsh: number
    ft4?: number
    vd: number
    weight: number
}

/**
 * Calculates the recommended levothyroxine dose using a coupled HPT-axis
 * steady-state PK/PD model fitted via Bayesian Maximum A Posteriori (MAP)
 * estimation with a safeguarded Levenberg–Marquardt optimizer.
 *
 * Parameter vector θ:
 *   • η     — Oral absorption efficiency (prior 0.80 ± 0.15)
 *   • k_e   — Euthyroid baseline T4 elimination rate (log-normal prior ln(0.10), σ = 0.20)
 *   • f_set — Individual euthyroid fT4 setpoint at TSH = 1.5 µIU/mL (prior 1.25 ± 0.18 ng/dL)
 *   • G_T   — Max native thyroid T4 secretory capacity (LBM-scaled; locked to 0 for total thyroidectomy)
 *
 * Objective (negative log-posterior, log-TSH + fT4 + normalized priors):
 *   J(θ) = ½ Σᵢ wᵢ [ ((ln TSH_i − ln T̂SH_i) / σ_lnTSH)² + ((fT4_i − f̂T4_i) / σ_fT4)² ]
 *        + ½ Σⱼ ((zⱼ − z_prior,j) / σⱼ)²
 *
 * Exact Closed-Form Dose Inversion:
 *   fT4_target = f_set + (1/φ) · ln((TSH_max/TSH_target − 1) / (TSH_max/1.5 − 1))
 *   D* = ((k_e,eff(fT4_target) · V_d / α) · fT4_target − G_T · TSH_target/(D_T + TSH_target)) / η
 */
export function calculateMapDose(
    patient: PatientProfile,
    history: (LabRecord & { antiTpo?: number; antiTg?: number })[]
): EstimationResult {
    if (!history || history.length === 0) {
        throw new Error('At least one lab observation is required for Bayesian titration.')
    }

    // Sort defensively by date so latestLab is always chronological
    const sortedHistory = [...history].sort(
        (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()
    )

    const latestLab = sortedHistory[sortedHistory.length - 1]
    const weight = latestLab.weightKg

    if (!weight || weight <= 0) {
        throw new Error('Valid patient weight in kg is required for estimation.')
    }
    if (!latestLab.tshMeasured || latestLab.tshMeasured <= 0) {
        throw new Error('Valid measured TSH is required for calculation.')
    }

    const warnings: string[] = []

    // Detect Hashimoto's from profile flag OR elevated thyroid antibodies in history
    const hasAutoimmuneEvidence =
        patient.isHashimotos ||
        sortedHistory.some((r) => (r.antiTpo ?? 0) > 35 || (r.antiTg ?? 0) > 40)

    const latestLbm = computeLbm(latestLab, patient)
    const latestVd = VD_PER_KG_LBM * latestLbm
    const latestAge = computeAgeYears(latestLab.date, patient.birthYear)
    const latestTimeMs = new Date(latestLab.date).getTime()

    // ── 1. Prepare Longitudinal Cycles & Screen Input Units ──────────────────
    const cycles: PreparedCycle[] = sortedHistory.map((rec) => {
        const lbm = computeLbm(rec, patient)
        const vd = VD_PER_KG_LBM * lbm
        const D = Math.max(0, rec.dailyDoseMcg ?? 0)

        let ft4: number | undefined
        if (rec.freeT4 !== undefined && rec.freeT4 > 0) {
            if (rec.freeT4 > MAX_PLAUSIBLE_FT4_NG_DL) {
                const approxNgDl = (rec.freeT4 / PMOL_PER_NG_DL).toFixed(2)
                warnings.push(
                    `Lab on ${rec.date} has Free T4 = ${rec.freeT4}, which looks like pmol/L rather than ng/dL (~${approxNgDl} ng/dL). It was excluded from the fit—please convert to ng/dL.`
                )
            } else {
                ft4 = rec.freeT4
            }
        }

        // Mild recency decay ONLY for intact Hashimoto's logs spanning > 6 months,
        // reflecting gradual autoimmune loss of thyroid secretory capacity over years.
        let recencyWeight = 1.0
        if (
            patient.thyroidStatus === 'intact' &&
            hasAutoimmuneEvidence &&
            Number.isFinite(latestTimeMs)
        ) {
            const recTimeMs = new Date(rec.date).getTime()
            if (Number.isFinite(recTimeMs)) {
                const daysAgo = Math.max(0, (latestTimeMs - recTimeMs) / (1000 * 60 * 60 * 24))
                if (daysAgo > 180) {
                    recencyWeight = Math.max(0.5, Math.exp((-Math.LN2 * (daysAgo - 180)) / 730))
                }
            }
        }

        return {
            date: rec.date,
            D,
            tsh: rec.tshMeasured,
            ft4,
            vd,
            weight: recencyWeight,
        }
    })

    // ── 2. Physiologically Scaled Population Priors ──────────────────────────
    // Mild age adjustment to baseline T4 clearance above age 60 (max −20 %)
    const ageClearanceFactor = Math.max(0.80, 1 - 0.005 * Math.max(0, latestAge - 60))
    const kePrior = KE_PRIOR_BASE * ageClearanceFactor
    const lnKePrior = Math.log(kePrior)

    const hasNativeGland = patient.thyroidStatus !== 'total_thyroidectomy'

    // LBM-scaled prior for max thyroid secretory capacity G_T (mcg/day)
    const gTPrior =
        patient.thyroidStatus === 'intact'
            ? (hasAutoimmuneEvidence ? 1.15 : 1.45) * latestLbm
            : patient.thyroidStatus === 'partial_resection'
                ? 0.45 * latestLbm
                : 0

    const sigmaGT =
        patient.thyroidStatus === 'intact'
            ? 1.50 * latestLbm
            : 0.80 * latestLbm

    const maxGT =
        patient.thyroidStatus === 'intact'
            ? 6.0 * latestLbm
            : 3.0 * latestLbm

    // Parameter vector z = [η, ln(k_e), f_set, (G_T if native gland exists)]
    const prior = hasNativeGland
        ? [ETA_PRIOR, lnKePrior, FSET_PRIOR, gTPrior]
        : [ETA_PRIOR, lnKePrior, FSET_PRIOR]

    const sigma = hasNativeGland
        ? [SIGMA_ETA, SIGMA_LN_KE, SIGMA_FSET, sigmaGT]
        : [SIGMA_ETA, SIGMA_LN_KE, SIGMA_FSET]

    const lb = hasNativeGland
        ? [0.20, Math.log(0.04), 0.75, 0.0]
        : [0.20, Math.log(0.04), 0.75]

    const ub = hasNativeGland
        ? [1.00, Math.log(0.25), 1.90, maxGT]
        : [1.00, Math.log(0.25), 1.90]

    const numParams = prior.length
    const clampParams = (z: number[]): number[] =>
        z.map((v, i) => Math.max(lb[i], Math.min(ub[i], v)))

    // Residual vector r(z) such that J(z) = 0.5 * Σ r_k(z)²
    const evalResiduals = (z: number[]): number[] => {
        const eta = z[0]
        const ke = Math.exp(z[1])
        const fSet = z[2]
        const gT = hasNativeGland ? z[3] : 0

        const res: number[] = []
        for (const c of cycles) {
            const sqrtW = Math.sqrt(c.weight)

            // Total thyroidectomy on D = 0 is a pre-initiation washout lab:
            // steady-state PK flux is 0, so only the (fT4, TSH) PD pair is informative.
            if (!hasNativeGland && c.D <= 0) {
                if (c.ft4 !== undefined) {
                    const tPd = tshSteady(c.ft4, fSet)
                    res.push(
                        (sqrtW * (Math.log(Math.max(tPd, 1e-4)) - Math.log(Math.max(c.tsh, 1e-4)))) /
                        (SIGMA_LN_TSH * 1.5)
                    )
                }
                continue
            }

            const { ft4, tsh } = solveSteadyState(c.D, eta, gT, ke, fSet, c.vd)
            res.push(
                (sqrtW * (Math.log(Math.max(tsh, 1e-4)) - Math.log(Math.max(c.tsh, 1e-4)))) /
                SIGMA_LN_TSH
            )
            if (c.ft4 !== undefined) {
                res.push((sqrtW * (ft4 - c.ft4)) / SIGMA_FT4)
            }
        }

        // Gaussian priors in parameter space (log-normal for k_e)
        for (let j = 0; j < numParams; j++) {
            res.push((z[j] - prior[j]) / sigma[j])
        }

        return res
    }

    const evalCost = (r: number[]): number => {
        let sumSq = 0
        for (let i = 0; i < r.length; i++) sumSq += r[i] * r[i]
        return 0.5 * sumSq
    }

    // ── 3. Safeguarded Levenberg–Marquardt MAP Optimizer ─────────────────────
    let z = [...prior]
    let r = evalResiduals(z)
    let cost = evalCost(r)
    let mu = 1e-2

    for (let iter = 0; iter < LM_MAX_ITER; iter++) {
        const m = r.length
        const J: number[][] = Array.from({ length: m }, () => new Array<number>(numParams).fill(0))

        // Central finite-difference Jacobian
        for (let j = 0; j < numParams; j++) {
            const eps = 1e-6 * Math.max(1, Math.abs(z[j]), sigma[j])
            const zPlus = [...z]
            const zMinus = [...z]
            zPlus[j] = Math.min(ub[j], z[j] + eps)
            zMinus[j] = Math.max(lb[j], z[j] - eps)
            const denom = zPlus[j] - zMinus[j]
            if (denom <= 0) continue

            const rPlus = evalResiduals(zPlus)
            const rMinus = evalResiduals(zMinus)
            for (let i = 0; i < m; i++) {
                J[i][j] = (rPlus[i] - rMinus[i]) / denom
            }
        }

        // Normal equations: (JᵀJ + μ·diag(max(JᵀJ, 1))) Δz = −Jᵀr
        const JTJ: number[][] = Array.from(
            { length: numParams },
            () => new Array<number>(numParams).fill(0)
        )
        const JTr = new Array<number>(numParams).fill(0)

        for (let a = 0; a < numParams; a++) {
            let g = 0
            for (let i = 0; i < m; i++) g += J[i][a] * r[i]
            JTr[a] = g
            for (let b = a; b < numParams; b++) {
                let s = 0
                for (let i = 0; i < m; i++) s += J[i][a] * J[i][b]
                JTJ[a][b] = s
                JTJ[b][a] = s
            }
        }

        let stepAccepted = false
        let converged = false

        for (let attempt = 0; attempt < LM_MAX_ATTEMPTS; attempt++) {
            const A = JTJ.map((row, a) =>
                row.map((val, b) => (a === b ? val + mu * Math.max(val, 1.0) : val))
            )
            const rhs = JTr.map((v) => -v)
            const dz = solveLinearSystem(A, rhs)

            if (!dz) {
                mu = Math.min(mu * 10, 1e10)
                continue
            }

            const zTrial = clampParams(z.map((v, j) => v + dz[j]))
            const rTrial = evalResiduals(zTrial)
            const costTrial = evalCost(rTrial)

            if (costTrial < cost) {
                const relImprovement = (cost - costTrial) / Math.max(cost, 1e-12)
                let maxNormStep = 0
                for (let j = 0; j < numParams; j++) {
                    maxNormStep = Math.max(maxNormStep, Math.abs(zTrial[j] - z[j]) / sigma[j])
                }

                z = zTrial
                r = rTrial
                cost = costTrial
                mu = Math.max(mu / 3, 1e-9)
                stepAccepted = true

                if (relImprovement < 1e-10 && maxNormStep < 1e-7) {
                    converged = true
                }
                break
            } else {
                mu = Math.min(mu * 5, 1e10)
            }
        }

        if (!stepAccepted || converged) break
    }

    const etaHat = z[0]
    const keHat = Math.exp(z[1])
    const fSetHat = z[2]
    const gTHat = hasNativeGland ? z[3] : 0

    // ── 4. Exact Closed-Form Dose Inversion at Target TSH ────────────────────
    const targetTsh = Math.max(0.05, Math.min(patient.targetTsh || 1.5, 10.0))
    const ft4Target = ft4FromTsh(targetTsh, fSetHat)
    const clAtTarget = keHat * keStateMultiplier(ft4Target, fSetHat) * latestVd
    const sEndAtTarget = endogenousT4AtTsh(targetTsh, gTHat)

    const rawD = ((clAtTarget / ALPHA) * ft4Target - sEndAtTarget) / etaHat

    // ── 5. Quantization (12.5 mcg steps) & Clinical Guardrails ───────────────
    let recommendedDose = Math.round(rawD / 12.5) * 12.5
    recommendedDose = Math.max(0, Math.min(recommendedDose, 300))

    // ── 6. Steady-State Forecast at Recommended Dose (6–8 weeks) ─────────────
    const predicted = solveSteadyState(recommendedDose, etaHat, gTHat, keHat, fSetHat, latestVd)
    const predictedTsh = parseFloat(predicted.tsh.toFixed(2))
    const predictedFt4 = parseFloat(predicted.ft4.toFixed(2))

    // ── 7. Clinical Warnings & Interpretability Diagnostics ──────────────────
    const currentDose = Math.max(0, latestLab.dailyDoseMcg ?? 0)
    const doseDelta = recommendedDose - currentDose
    const hasMedicatedHistory = cycles.some((c) => c.D > 0)

    if (!hasMedicatedHistory) {
        warnings.push(
            'Baseline-only estimate (no prior medicated labs yet): oral absorption (η) and baseline clearance (k_e) remain near population averages until your first 6–8 week follow-up lab.'
        )
    }
    if (rawD <= 6.25) {
        warnings.push(
            'Calculated requirement is at or below zero for your target TSH—your current thyroid output already meets or exceeds target. Review with your clinician before taking or changing levothyroxine.'
        )
    } else if (rawD > 300) {
        warnings.push(
            `Uncapped calculated dose (${rawD.toFixed(0)} mcg/day) exceeds the 300 mcg/day guardrail. Evaluate adherence, GI malabsorption, or interfering medications with your clinician.`
        )
    }
    if (latestAge >= 60 && (doseDelta > 25 || (currentDose === 0 && recommendedDose > 50))) {
        warnings.push(
            'Age ≥ 60 note: guidelines (ATA) typically favor gradual titration (12.5–25 mcg increments) for cardiac safety rather than jumping straight to full target replacement.'
        )
    } else if (doseDelta >= 75) {
        warnings.push(
            `Large single-step increase (+${doseDelta} mcg/day). Clinicians often step up incrementally with 6–8 week lab checks to improve tolerability.`
        )
    }
    if (
        latestLab.freeT3 !== undefined &&
        latestLab.freeT3 > 0 &&
        latestLab.freeT3 < 3.1 &&
        latestLab.freeT4 !== undefined &&
        latestLab.freeT4 >= 1.4 &&
        latestLab.freeT4 <= MAX_PLAUSIBLE_FT4_NG_DL
    ) {
        warnings.push(
            `Latest Free T3 (${latestLab.freeT3} pmol/L) is low despite upper-normal Free T4 (${latestLab.freeT4} ng/dL), which may indicate reduced peripheral T4→T3 conversion—worth discussing with your clinician.`
        )
    }

    // ── 8. Assemble Output ───────────────────────────────────────────────────
    const individualClearance = parseFloat((keHat * latestVd).toFixed(2))
    const objectiveValue = parseFloat(cost.toFixed(4))

    const fittedParameters: FittedParameters = {
        absorptionEfficiency: parseFloat(etaHat.toFixed(3)),
        eliminationRatePerDay: parseFloat(keHat.toFixed(4)),
        t4HalfLifeDays: parseFloat((Math.LN2 / keHat).toFixed(1)),
        maxEndogenousCapacityMcg: parseFloat(gTHat.toFixed(1)),
        endogenousAtTargetMcg: parseFloat(sEndAtTarget.toFixed(1)),
        ft4SetpointNgDl: parseFloat(fSetHat.toFixed(2)),
    }

    const isUnmedicated = currentDose === 0
    const calculationNote = isUnmedicated
        ? `Initial Starting Dose (${latestLab.date}): Unmedicated baseline (TSH ${latestLab.tshMeasured} µIU/mL) -> Recommended ${recommendedDose} mcg/day`
        : `Titration Adjustment (${latestLab.date}): Current ${currentDose} mcg/day (TSH ${latestLab.tshMeasured} µIU/mL) -> Recommended ${recommendedDose} mcg/day`

    return {
        recommendedDoseMcg: recommendedDose,
        leanBodyMassKg: parseFloat(latestLbm.toFixed(1)),
        latestWeightKg: weight,
        individualClearance,
        predictedTsh,
        predictedFt4,
        objectiveValue,
        calculationNote,
        fittedParameters,
        warnings,
    }
}
