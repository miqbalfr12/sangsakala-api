import { buildAduanRoundsPlan } from "./src/routes/admin/gbt-aduan.js";
console.log(buildAduanRoundsPlan(16, 1, 1, [], []).matches.map(m => ({ m: m.matchNumber, round: m.roundKey, fA: m.feederA, fB: m.feederB })));
