const express = require("express");
const prisma  = require("../config/db");
const { protect } = require("../middleware/auth");
const { priceCart, MAX_QTY, stockRecordOf, isAvailable, maxQtyOf } = require("../utils/pricing");

const router = express.Router();
router.use(protect);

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
      maxQty:      cart.lines[i].maxQty,          // most the customer can have (stock-limited)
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
    }

    // Stock check: with sizes the SIZE's stock counts, otherwise the product's.
    const rec = variant || product;
    if (!isAvailable(rec)) {
      return res.status(400).json({ success: false, message: variant ? "This size is out of stock!" : "This product is out of stock!" });
    }
    const limit      = maxQtyOf(rec);
    const variantKey = variant ? variant.id : "base";
    const existing   = await prisma.cartItem.findUnique({
      where: { userId_productId_variantKey: { userId: req.user.id, productId, variantKey } },
    });
    const inCart  = existing ? existing.quantity : 0;
    const canAdd  = limit - inCart;
    if (canAdd <= 0) {
      return res.status(400).json({ success: false, message: `You already have the maximum available (${limit}) in your cart.` });
    }
    const addQty  = Math.min(quantity, canAdd);

    // Atomic add-or-increase: a double tap cannot create two rows.
    const cartItem = await prisma.cartItem.upsert({
      where:  { userId_productId_variantKey: { userId: req.user.id, productId, variantKey } },
      update: { quantity: { increment: addQty } },
      create: {
        userId: req.user.id, productId, variantKey, quantity: addQty,
        variantId:   variant ? variant.id   : null,
        variantSize: variant ? variant.size : null,   // taken from the database, not the browser
      },
      include: { product: true, variant: true },
    });

    if (cartItem.quantity > MAX_QTY) {
      await prisma.cartItem.update({ where: { id: cartItem.id }, data: { quantity: MAX_QTY } });
      cartItem.quantity = MAX_QTY;
    }

    const clamped = addQty < quantity;
    res.json({
      success: true,
      message: clamped ? `Only ${limit} available. Cart updated to ${cartItem.quantity}.` : "Added to cart!",
      limited: clamped,
      cartItem,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── PUT /api/cart/:id ──────────────────────────
router.put("/:id", async (req, res) => {
  try {
    const quantity = toQty(req.body.quantity);
    if (quantity === null) return res.status(400).json({ success: false, message: "Quantity must be a whole number from 1 to 99!" });

    const item = await prisma.cartItem.findFirst({
      where:   { id: req.params.id, userId: req.user.id },   // owner check
      include: { product: true, variant: true },
    });
    if (!item) return res.status(404).json({ success: false, message: "Cart item not found!" });

    const limit = maxQtyOf(stockRecordOf(item));
    if (limit <= 0) return res.status(400).json({ success: false, message: "This item is out of stock. Please remove it from your cart." });
    const finalQty = Math.min(quantity, limit);

    await prisma.cartItem.update({ where: { id: item.id }, data: { quantity: finalQty } });
    res.json({
      success: true,
      quantity: finalQty,
      limited:  finalQty < quantity,
      message:  finalQty < quantity ? `Only ${limit} available.` : "Cart updated!",
    });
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
