// Crowd-dip press v3 — pump.fun 6H Paper Sprint (Dec 25), entry 3.
// Breadth-confirmed dip entries on established curves, profit-only cap-sized
// adds with an early boost, staged banking at 1.70x/2.40x, equity breaker.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

await runBot(createStrategy(PARAMS));
