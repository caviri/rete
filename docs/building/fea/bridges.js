// The closed-form relations of the thermal bridge analysis (bridges-model.js uses them; equations.ttl names them in an:implementedIn). Pure, no DOM.
// Units: m, W/(m K), m2K/W, W/(m2 K), degrees C, W per metre of depth.

// eqn:film-coefficient   h_f = 1 / R_s   (R_s = 0 means a fixed temperature: Infinity)
export function filmCoefficient(R) { return R > 0 ? 1 / R : Infinity; }

// eqn:wall-u-value   U = 1 / (R_si + sum_j d_j / lambda_j + R_se)       layers [{d, lambda}]
export function wallUValue(layers, Rsi, Rse) { return 1 / (Rsi + layers.reduce((a, l) => a + l.d / l.lambda, 0) + Rse); }

// eqn:wall-heat-flux   q = U (T_i - T_e)   (W/m2)
export function wallHeatFlux(U, Ti, Te) { return U * (Ti - Te); }

// eqn:interface-temperature   T_k = T_i - U (T_i - T_e) (R_si + sum_{j<=k} d_j / lambda_j), layers listed from inside to outside; returns [T_0 (inner surface), T_1, ..., T_n (outer surface)]
export function interfaceTemperatures(layers, Rsi, Rse, Ti, Te) {
  const q = wallHeatFlux(wallUValue(layers, Rsi, Rse), Ti, Te), out = []; let R = Rsi;
  out.push(Ti - q * R);
  for (const l of layers) { R += l.d / l.lambda; out.push(Ti - q * R); }
  return out;
}

// eqn:coupling-coefficient-2d   L2D = Phi / (T_i - T_e)   Phi: heat flow through the section per metre of depth
export function couplingCoefficient(Phi, Ti, Te) { return Phi / (Ti - Te); }

// eqn:linear-thermal-transmittance   psi = L2D - sum_j U_j l_j
// Sections with a second reservoir (the unheated cellar, the ground) weight each plain component by (T_i - T_j) / (T_i - T_e): pass `factors`; all 1 (the default) gives the plain formula.
export function linearTransmittance(L2D, Ulist, lengths, factors) {
  let s = 0; for (let j = 0; j < Ulist.length; j++) s += Ulist[j] * lengths[j] * (factors ? factors[j] : 1);
  return L2D - s;
}

// eqn:temperature-factor   f_Rsi = (T_si,min - T_e) / (T_i - T_e)
export function temperatureFactor(Tsi, Te, Ti) { return (Tsi - Te) / (Ti - Te); }
