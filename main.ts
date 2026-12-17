// Curve Guard entry: the grader runs `node /bot/main.ts`.
// The protocol shim is vendored (vendor/makefun-bot.ts, a byte-identical copy of the kit's
// sdk/ts file, so it stays out of the authorship counts); the strategy lives in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { CurveGuard } from './strategy.ts';

await runBot(new CurveGuard());
