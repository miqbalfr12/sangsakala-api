export function getCategoryOrderRank(cat: any): number {
  if (!cat) return 50;
  const s = (cat.slug || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const n = (cat.name || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  // 1. U9 Putra (U9PA)
  if (s.includes("u9pa") || (n.includes("u9") && (n.includes("putra") || n.includes("pa")))) return 1;
  // 2. U9 Putri (U9PI)
  if (s.includes("u9pi") || (n.includes("u9") && (n.includes("putri") || n.includes("pi")))) return 2;

  // 3. U12 Putra (U12PA)
  if (s.includes("u12pa") || (n.includes("u12") && (n.includes("putra") || n.includes("pa")))) return 3;
  // 4. U12 Putri (U12PI)
  if (s.includes("u12pi") || (n.includes("u12") && (n.includes("putri") || n.includes("pi")))) return 4;

  // 5. U15 Putra (U15PA)
  if (s.includes("u15pa") || (n.includes("u15") && (n.includes("putra") || n.includes("pa")))) return 5;
  // 6. U15 Putri (U15PI)
  if (s.includes("u15pi") || (n.includes("u15") && (n.includes("putri") || n.includes("pi")))) return 6;

  // 7. Dewasa Putra (DWSPA)
  if (
    s.includes("dewasapa") ||
    s.includes("dwspa") ||
    ((n.includes("dewasa") || n.includes("dws")) && (n.includes("putra") || n.includes("pa")))
  )
    return 7;

  // 8. Dewasa Putri (DWSPI)
  if (
    s.includes("dewasapi") ||
    s.includes("dwspi") ||
    ((n.includes("dewasa") || n.includes("dws")) && (n.includes("putri") || n.includes("pi")))
  )
    return 8;

  // Official / Pendamping
  if (s.includes("official") || n.includes("official")) return 99;

  return 50;
}

export function sortCategoriesCanonical<T = any>(cats: T[]): T[] {
  if (!Array.isArray(cats)) return [];
  const cleanCats = cats.filter((c: any) => {
    const s = (c?.slug || "").toLowerCase();
    const n = (c?.name || "").toLowerCase();
    return !s.includes("demo-template") && !n.includes("simulasi scoring") && !s.includes("simulasi");
  });

  return cleanCats.sort((a: any, b: any) => {
    const rankA = getCategoryOrderRank(a);
    const rankB = getCategoryOrderRank(b);
    if (rankA !== rankB) return rankA - rankB;
    return (a?.name || "").localeCompare(b?.name || "");
  });
}

