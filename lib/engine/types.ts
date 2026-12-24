export type ThyroidStatus = 'intact' | 'partial_resection' | 'total_thyroidectomy'
export type LbmMethod = 'dexa' | 'waist'

export interface PatientProfile {
    birthYear: number
    heightCm: number
    sex: 'male' | 'female'
    targetTsh: number
    thyroidStatus: ThyroidStatus
    isHashimotos: boolean
}

export interface LabRecord {
    id: string
    date: string
    weightKg: number
    lbmMethod: LbmMethod
    waistCm?: number
    dexaLbmKg?: number
    dailyDoseMcg: number
    tshMeasured: number
    freeT4?: number // ng/dL
    freeT3?: number // pmol/L
}

export interface OptimizationRun {
    id: string
    createdAt: string
    recommendedDoseMcg: number
    estimatedLbmKg: number
    estimatedClearance: number
    predictedTsh: number
    calculationNote: string
}

export interface FittedParameters {
    absorptionEfficiency: number     // η (fraction, 0.20–1.00)
    eliminationRatePerDay: number    // k_e (day⁻¹, euthyroid baseline)
    t4HalfLifeDays: number           // ln(2) / k_e (days)
    maxEndogenousCapacityMcg: number // G_T (mcg/day, 0 if total thyroidectomy)
    endogenousAtTargetMcg: number    // S_end(TSH_target) (mcg/day)
    ft4SetpointNgDl: number          // f_set (ng/dL at TSH = 1.5 µIU/mL)
}

export interface EstimationResult {
    latestWeightKg: number
    leanBodyMassKg: number
    individualClearance: number
    recommendedDoseMcg: number
    predictedTsh: number
    predictedFt4?: number
    objectiveValue: number
    calculationNote: string
    fittedParameters?: FittedParameters
    warnings?: string[]
}
