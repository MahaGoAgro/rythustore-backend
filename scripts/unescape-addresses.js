// One-time cleanup: old addresses were saved HTML-escaped ("4-56&#x2F;2").
// This restores the real text. Run a DRY RUN first, then add --apply.
//   node scripts/unescape-addresses.js            (shows what would change)
//   node scripts/unescape-addresses.js --apply    (writes the changes)
const prisma    = require("../src/config/db");
const validator = require("validator");

const APPLY = process.argv.includes("--apply");

(async () => {
  let changed = 0;

  for (const a of await prisma.address.findMany()) {
    const next = {
      label:   validator.unescape(a.label),
      line1:   validator.unescape(a.line1),
      city:    validator.unescape(a.city),
      state:   validator.unescape(a.state),
      pincode: validator.unescape(a.pincode),
    };
    if (Object.keys(next).some((k) => next[k] !== a[k])) {
      changed++;
      console.log("Address", a.id, "|", JSON.stringify(a.line1), "->", JSON.stringify(next.line1));
      if (APPLY) await prisma.address.update({ where: { id: a.id }, data: next });
    }
  }

  for (const o of await prisma.order.findMany({ select: { id: true, address: true } })) {
    const next = validator.unescape(o.address);
    if (next !== o.address) {
      changed++;
      console.log("Order  ", o.id, "|", JSON.stringify(o.address), "->", JSON.stringify(next));
      if (APPLY) await prisma.order.update({ where: { id: o.id }, data: { address: next } });
    }
  }

  console.log(`\n${changed} row(s) ${APPLY ? "updated" : "would change (dry run, nothing written)"}.`);
  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
