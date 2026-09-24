export function getCategoryOrderRank(catOrVal: any): number {
  if (!catOrVal) return 50;
  let s = "";
  let n = "";
  if (typeof catOrVal === "string") {
    s = catOrVal.toLowerCase().replace(/[^a-z0-9]/g, "");
    n = s;
  } else {
    s = (catOrVal.slug || catOrVal.key || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    n = (catOrVal.name || catOrVal.nama || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  const isPutra = s.includes("pa") || s.includes("putra") || n.includes("putra") || n.includes("pa");
  const isPutri = s.includes("pi") || s.includes("putri") || n.includes("putri") || n.includes("pi");

  // 1. U9 Putra (U9PA)
  if ((s.includes("u9") || n.includes("u9")) && isPutra) return 1;
  // 2. U9 Putri (U9PI)
  if ((s.includes("u9") || n.includes("u9")) && isPutri) return 2;

  // 3. U12 Putra (U12PA)
  if ((s.includes("u12") || n.includes("u12")) && isPutra) return 3;
  // 4. U12 Putri (U12PI)
  if ((s.includes("u12") || n.includes("u12")) && isPutri) return 4;

  // 5. U15 Putra (U15PA)
  if ((s.includes("u15") || n.includes("u15")) && isPutra) return 5;
  // 6. U15 Putri (U15PI)
  if ((s.includes("u15") || n.includes("u15")) && isPutri) return 6;

  // 7. U18 Putra (U18PA)
  if ((s.includes("u18") || n.includes("u18")) && isPutra) return 7;
  // 8. U18 Putri (U18PI)
  if ((s.includes("u18") || n.includes("u18")) && isPutri) return 8;

  // 9. Dewasa Putra (DWSPA) (non-jemparing)
  if (
    !s.includes("jemparing") &&
    !n.includes("jemparing") &&
    (s.includes("dewasapa") ||
      s.includes("dwspa") ||
      ((n.includes("dewasa") || n.includes("dws")) && isPutra))
  )
    return 9;

  // 10. Dewasa Putri (DWSPI) (non-jemparing)
  if (
    !s.includes("jemparing") &&
    !n.includes("jemparing") &&
    (s.includes("dewasapi") ||
      s.includes("dwspi") ||
      ((n.includes("dewasa") || n.includes("dws")) && isPutri))
  )
    return 10;

  // 11. Dewasa Jemparing Putra
  if ((s.includes("jemparing") || n.includes("jemparing")) && isPutra) return 11;

  // 12. Dewasa Jemparing Putri
  if ((s.includes("jemparing") || n.includes("jemparing")) && isPutri) return 12;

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

