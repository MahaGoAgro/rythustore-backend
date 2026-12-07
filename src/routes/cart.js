const express = require("express");
const prisma  = require("../config/db");
const { protect } = require("../middleware/auth");
const { priceCart } = require("../utils/pricing");

const router = express.Router();
router.use(protect);

const MAX_QTY = 99;
const toQty = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= MAX_QTY ? n : null;
};

// ── GET /api/cart ──────────────────────────────
router.get("/", async (req, res) => {
  try {
    const cart  = await priceCart(req.user.id);
    const items = cart.items.map((item, i) => ({
      ...item,
      variantSize: item.variant ? item.variant.size : null,
      unitPrice:   cart.lines[i].unitPrice,
      lineTotal:   cart.lines[i].lineTotal,
    }));
    res.json({ success: true, count: items.length, total: cart.total, items });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── POST /api/cart/add ─────────────────────────
router.post("/add", async (req, res) => {
  try {
    const { productId, variantId } = req.body;
    const quantity = toQty(req.body.quantity ?? 1);

    if (!productId) return res.status(400).json({ success: false, message: "Product ID is required!" });
    if (quantity === null) return res.status(400).json({ success: false, message: "Quantity must be a whole number from 1 to 99!" });

    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) return res.status(404).json({ success: false, message: "Product not found!" });
    if (!product.inStock) return res.status(400).json({ success: false, message: "This product is out of stock!" });

    let variant = null;
    if (variantId) {
      variant = await prisma.productVariant.findUnique({ where: { id: variantId } });
      // The size must belong to THIS product, otherwise a cheap size of product A
      // could be attached to product B.
      if (!variant || variant.productId !== productId) {
        return res.status(404).json({ success: false, message: "Size option not found for this product!" });
      }
      if (!variant.inStock) return res.status(400).json({ success: false, message: "This size is out of stock!" });
    }

    const variantKey = variant ? variant.id : "base";

    // Atomic add-or-increase: a double tap cannot create two rows.
    const cartItem = await prisma.cartItem.upsert({
      where:  { userId_productId_variantKey: { userId: req.user.id, productId, variantKey } },
      update: { quantity: { increment: quantity } },
      create: {
        userId: req.user.id, productId, variantKey, quantity,
        variantId:   variant ? variant.id   : null,
        variantSize: variant ? variant.size : null,   // taken from the database, not the browser
      },
      include: { product: true, variant: true },
    });

    if (cartItem.quantity > MAX_QTY) {
      await prisma.cartItem.update({ where: { id: cartItem.id }, data: { quantity: MAX_QTY } });
      cartItem.quantity = MAX_QTY;
    }

    res.json({ success: true, message: "Added to cart!", cartItem });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── PUT /api/cart/:id ──────────────────────────
router.put("/:id", async (req, res) => {
  try {
    const quantity = toQty(req.body.quantity);
    if (quantity === null) return res.status(400).json({ success: false, message: "Quantity must be a whole number from 1 to 99!" });

    const result = await prisma.cartItem.updateMany({
      where: { id: req.params.id, userId: req.user.id },   // owner check
      data:  { quantity },
    });
    if (result.count === 0) return res.status(404).json({ success: false, message: "Cart item not found!" });

    res.json({ success: true, message: "Cart updated!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── DELETE /api/cart/:id ───────────────────────
router.delete("/:id", async (req, res) => {
  try {
    await prisma.cartItem.deleteMany({ where: { id: req.params.id, userId: req.user.id } });
    res.json({ success: true, message: "Item removed from cart!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── DELETE /api/cart ───────────────────────────
router.delete("/", async (req, res) => {
  try {
    await prisma.cartItem.deleteMany({ where: { userId: req.user.id } });
    res.json({ success: true, message: "Cart cleared!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
