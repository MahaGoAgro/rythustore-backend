const express = require("express");
const prisma  = require("../config/db");
const { protect, adminOnly } = require("../middleware/auth");
const { CATEGORY_KEYS } = require("../utils/categories");

const router = express.Router();

const withVariants = { variants: { orderBy: { price: "asc" } } };

// stock rules shared with cart + checkout
const { isAvailable, maxQtyOf } = require("../utils/pricing");

// parse the admin's stock box: "" / null = not tracked, otherwise a whole number >= 0
const parseStock = (v) => {
  if (v === undefined) return undefined;                 // field not sent: leave unchanged
  if (v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error("Stock must be a whole number (0 or more).");
  return n;
};

// Adds what the pages need: per-size availability, the most you can buy, and the
// "popular" size (the one customers buy most), which the page opens on by default.
const decorate = async (products) => {
  const variantIds = products.flatMap((p) => p.variants.map((v) => v.id));
  const popularity = {};
  if (variantIds.length) {
    const rows = await prisma.orderItem.groupBy({
      by: ["variantId"],
      where: { variantId: { in: variantIds }, order: { status: { not: "CANCELLED" } } },
      _sum: { quantity: true },
    });
    rows.forEach((r) => { popularity[r.variantId] = r._sum.quantity || 0; });
  }
  return products.map((p) => {
    const variants = p.variants.map((v) => ({ ...v, available: isAvailable(v), maxQty: maxQtyOf(v), sold: popularity[v.id] || 0 }));
    const sellable = variants.filter((v) => v.available);
    // most purchased size wins; if nobody has bought yet, no default is forced (page falls back to first)
    let popularId = null, best = 0;
    sellable.forEach((v) => { if (v.sold > best) { best = v.sold; popularId = v.id; } });
    variants.forEach((v) => { v.popular = v.id === popularId; });
    const hasSizes = variants.length > 0;
    return {
      ...p,
      variants,
      available: p.inStock && (hasSizes ? sellable.length > 0 : isAvailable(p)),
      maxQty:    hasSizes ? undefined : maxQtyOf(p),
    };
  });
};

// ── GET /api/products ──────────────────────────
router.get("/", async (req, res) => {
  try {
    const { category, search, flashSale, bestseller, minPrice, maxPrice, sort } = req.query;

    const where = { inStock: true };

    if (category)              where.category        = String(category).toUpperCase();
    if (flashSale === "true")  where.flashSaleEndsAt = { gt: new Date() };
    if (bestseller === "true") where.isBestseller    = true;

    if (search) {
      where.OR = [
        { name:  { contains: String(search), mode: "insensitive" } },
        { brand: { contains: String(search), mode: "insensitive" } },
        { desc:  { contains: String(search), mode: "insensitive" } },
      ];
    }

    if (minPrice || maxPrice) {
      where.price = {};
      if (minPrice) where.price.gte = parseFloat(minPrice);
      if (maxPrice) where.price.lte = parseFloat(maxPrice);
    }

    let orderBy = { rating: "desc" };
    if (sort === "price_asc")  orderBy = { price: "asc" };
    if (sort === "price_desc") orderBy = { price: "desc" };
    if (sort === "newest")     orderBy = { createdAt: "desc" };
    if (sort === "discount")   orderBy = { discount: "desc" };

    const found    = await prisma.product.findMany({ where, orderBy, include: withVariants });
    const products = await decorate(found);

    res.json({ success: true, count: products.length, products });
  } catch (err) {
    console.error("Products GET error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── GET /api/products/:id ──────────────────────
router.get("/:id", async (req, res) => {
  try {
    const product = await prisma.product.findUnique({ where: { id: req.params.id }, include: withVariants });
    if (!product) return res.status(404).json({ success: false, message: "Product not found!" });
    const [decorated] = await decorate([product]);
    res.json({ success: true, product: decorated });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── POST /api/products ─────────────────────────
router.post("/", protect, adminOnly, async (req, res) => {
  try {
    const { name, brand, category, price, originalPrice, discount,
            isBestseller, flashSaleEndsAt, unit, desc, imageUrl, badge, rating, reviews } = req.body;
    const stock = parseStock(req.body.stock);

    if (!name || !brand || !category || !price || !unit || !desc) {
      return res.status(400).json({ success: false, message: "Please fill all required fields!" });
    }
    if (!CATEGORY_KEYS.includes(String(category).toUpperCase())) {
      return res.status(400).json({ success: false, message: "Invalid category!" });
    }

    const product = await prisma.product.create({
      data: {
        name, brand, desc,
        category:        String(category).toUpperCase(),
        price:           parseFloat(price),
        originalPrice:   originalPrice ? parseFloat(originalPrice) : null,
        discount:        discount      ? parseInt(discount)        : 0,
        isBestseller:    isBestseller === true || isBestseller === "true",
        flashSaleEndsAt: flashSaleEndsAt ? new Date(flashSaleEndsAt) : null,
        unit,
        imageUrl: imageUrl || null,
        badge:    badge    || null,
        rating:   rating   ? parseFloat(rating) : 0,
        reviews:  reviews  ? parseInt(reviews)  : 0,
        stock:    stock === undefined ? null : stock,
      },
    });

    res.status(201).json({ success: true, message: "Product added!", product });
  } catch (err) {
    res.status(/^Stock must/.test(err.message) ? 400 : 500).json({ success: false, message: err.message });
  }
});

// ── PUT /api/products/:id ──────────────────────
router.put("/:id", protect, adminOnly, async (req, res) => {
  try {
    const { name, brand, category, price, originalPrice, discount,
            isBestseller, flashSaleEndsAt, unit, desc, imageUrl, badge, rating, reviews } = req.body;
    const stock = parseStock(req.body.stock);

    if (category && !CATEGORY_KEYS.includes(String(category).toUpperCase())) {
      return res.status(400).json({ success: false, message: "Invalid category!" });
    }

    const product = await prisma.product.update({
      where: { id: req.params.id },
      data: {
        name, brand, desc,
        category:        category ? String(category).toUpperCase() : undefined,
        price:           price    ? parseFloat(price)              : undefined,
        originalPrice:   originalPrice ? parseFloat(originalPrice) : null,
        discount:        discount ? parseInt(discount)             : 0,
        isBestseller:    isBestseller === true || isBestseller === "true",
        flashSaleEndsAt: flashSaleEndsAt ? new Date(flashSaleEndsAt) : null,
        unit,
        imageUrl: imageUrl || null,
        badge:    badge    || null,
        rating:   rating   ? parseFloat(rating) : undefined,
        reviews:  reviews  ? parseInt(reviews)  : undefined,
        stock,
      },
    });

    res.json({ success: true, message: "Product updated!", product });
  } catch (err) {
    res.status(/^Stock must/.test(err.message) ? 400 : 500).json({ success: false, message: err.message });
  }
});

// ── DELETE /api/products/:id ───────────────────
router.delete("/:id", protect, adminOnly, async (req, res) => {
  try {
    await prisma.product.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: "Product deleted!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
