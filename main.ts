// Entrypoint for the pump.fun replay grader (`node /bot/main.ts`).
// The strategy itself lives in strategy.ts; vendor/makefun-bot.ts is the
// kit's SDK shim, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
