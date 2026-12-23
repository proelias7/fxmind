import type { Register } from 'claude-code'

import { register as registerEffort } from './effort'
import { registerFxpilot } from './fxpilot'
import { registerRefine } from './refine'

// One module: the bar above the prompt (./effort), the prompt
// refiner (./refine), multi-agent orchestration (./orchestration) and
// fxpilot drawings (./fxpilot).
export const register: Register = (on, options) => {
  registerEffort(on, options)
  registerRefine(on, options)
  registerFxpilot(on)
}
