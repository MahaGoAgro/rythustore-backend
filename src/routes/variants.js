const express = require("express");
const prisma  = require("../config/db");
const { protect, adminOnly } = require("../middleware/auth");

const router = express.Router();

// ── GET /api/variants/:productId ───────────────
// Get all variants for a product
router.get("/:productId", async (req, res) => {
  try {
    const variants = await prisma.productVariant.findMany({
      where:   { productId: req.params.productId },
      orderBy: { price: "asc" },
    });
    res.json({ success: true, variants });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Validate numbers and compute the discount on the SERVER (never trust the browser).
const readVariant = (body, partial) => {
  const out = {};
  if (body.size !== undefined || !partial) {
    const size = String(body.size || "").trim().slice(0, 30);
    if (!size) return { error: "Size is required (e.g. 250 ml)." };
    out.size = size;
  }
  if (body.price !== undefined || !partial) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price <= 0) return { error: "Enter a valid price." };
    out.price = price;
  }
  if (body.originalPrice !== undefined) {
    const o = body.originalPrice === "" || body.originalPrice === null ? null : Number(body.originalPrice);
    if (o !== null && (!Number.isFinite(o) || o <= 0)) return { error: "Enter a valid MRP." };
    out.originalPrice = o;
  }
  if (body.inStock !== undefined) out.inStock = !!body.inStock;
  if (body.stock !== undefined) {
    if (body.stock === null || body.stock === "") out.stock = null;          // not tracked
    else {
      const n = Number(body.stock);
      if (!Number.isInteger(n) || n < 0) return { error: "Stock must be a whole number (0 or more)." };
      out.stock = n;
    }
  }
  return { data: out };
};
const withDiscount = (d, current) => {
  const price = d.price !== undefined ? d.price : current.price;
  const orig  = d.originalPrice !== undefined ? d.originalPrice : current.originalPrice;
  if (orig && orig < price) return { error: "MRP cannot be lower than the selling price." };
  d.discount = orig && orig > price ? Math.round(((orig - price) / orig) * 100) : 0;
  return { data: d };
};

// ── POST /api/variants/:productId ──────────────
// Admin only — add a variant to a product
router.post("/:productId", protect, adminOnly, async (req, res) => {
  try {
    const parsed = readVariant(req.body, false);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    const full = withDiscount({ originalPrice: null, ...parsed.data }, { price: parsed.data.price, originalPrice: null });
    if (full.error) return res.status(400).json({ success: false, message: full.error });

    const product = await prisma.product.findUnique({ where: { id: req.params.productId } });
    if (!product) return res.status(404).json({ success: false, message: "Product not found!" });

    const variant = await prisma.productVariant.create({
      data: { productId: req.params.productId, inStock: true, ...full.data },
    });
    res.status(201).json({ success: true, variant });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── PUT /api/variants/:id ──────────────────────
// Admin only — update a variant (size, price, MRP, stock). Fields you leave out stay as they were.
router.put("/:id", protect, adminOnly, async (req, res) => {
  try {
    const current = await prisma.productVariant.findUnique({ where: { id: req.params.id } });
    if (!current) return res.status(404).json({ success: false, message: "Size option not found!" });

    const parsed = readVariant(req.body, true);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    const full = withDiscount(parsed.data, current);
    if (full.error) return res.status(400).json({ success: false, message: full.error });

    const variant = await prisma.productVariant.update({ where: { id: req.params.id }, data: full.data });
    res.json({ success: true, variant });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── DELETE /api/variants/:id ───────────────────
// Admin only — delete a variant
router.delete("/:id", protect, adminOnly, async (req, res) => {
  try {
    await prisma.productVariant.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: "Variant deleted!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
