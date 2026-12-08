const express = require("express");
const prisma  = require("../config/db");
const { protect, adminOnly } = require("../middleware/auth");
const log = require("../utils/logger");
const { createOrderFromCart, resolveAddress, CartError } = require("../utils/pricing");

const router = express.Router();

router.use(protect);

// ── GET /api/orders ────────────────────────────
// Customer: get own orders
// Admin: get ALL orders
router.get("/", async (req, res) => {
  try {
    const isAdmin = req.user.role === "ADMIN";

    const orders = await prisma.order.findMany({
      where: isAdmin ? {} : { userId: req.user.id },
      include: {
        items: { include: { product: true } },
        user:  isAdmin
          ? { select: { id: true, name: true, email: true, phone: true } }
          : false,
      },
      orderBy: { createdAt: "desc" },
    });

    res.json({ success: true, count: orders.length, orders });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── GET /api/orders/:id ────────────────────────
router.get("/:id", async (req, res) => {
  try {
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: {
        items: { include: { product: true } },
        user:  { select: { id: true, name: true, email: true } },
      },
    });

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found!" });
    }

    // Customers can only see their own orders
    if (req.user.role !== "ADMIN" && order.userId !== req.user.id) {
      return res.status(403).json({ success: false, message: "Access denied!" });
    }

    res.json({ success: true, order });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── POST /api/orders ───────────────────────────
// Place a COD order. The browser sends only the address id; prices, sizes and
// the total are all computed on the server from the cart.
router.post("/", async (req, res) => {
  try {
    const address = await resolveAddress(req.user.id, req.body.addressId, req.body.address);

    const order = await createOrderFromCart({
      userId:      req.user.id,
      address,
      paymentMode: "COD",
      status:      "PLACED",
    });

    log.info("ORDER_PLACED", { userId: req.user.id, orderId: order.id, total: order.totalAmount, mode: "COD" });

    res.status(201).json({ success: true, message: "Order placed successfully!", order });
  } catch (err) {
    if (err instanceof CartError) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    log.error("ORDER_PLACE_ERROR", err);
    res.status(500).json({ success: false, message: "Could not place your order. Please try again." });
  }
});

// ── PUT /api/orders/:id/status ─────────────────
// Admin only — update order status
router.put("/:id/status", adminOnly, async (req, res) => {
  try {
    const { status } = req.body;

    const validStatuses = ["PLACED", "CONFIRMED", "SHIPPED", "DELIVERED", "CANCELLED"];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Must be one of: ${validStatuses.join(", ")}`
      });
    }

    const order = await prisma.order.findUnique({ where: { id: req.params.id } });
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found!" });
    }

    // Cancelling puts the units back on the shelf (only for sizes/products whose stock is tracked).
    if (status === "CANCELLED" && order.status !== "CANCELLED") {
      const lines = await prisma.orderItem.findMany({ where: { orderId: order.id } });
      for (const l of lines) {
        if (l.variantId) {
          await prisma.productVariant.updateMany({ where: { id: l.variantId, stock: { not: null } }, data: { stock: { increment: l.quantity } } });
        } else {
          await prisma.product.updateMany({ where: { id: l.productId, stock: { not: null } }, data: { stock: { increment: l.quantity } } });
        }
      }
    }

    const updated = await prisma.order.update({
      where: { id: req.params.id },
      data:  { status },
      include: {
        items: { include: { product: true } },
        user:  { select: { id: true, name: true, email: true } },
      },
    });

    log.admin("ORDER_STATUS_UPDATED", {
      orderId:   req.params.id,
      oldStatus: order.status,
      newStatus: status,
      adminId:   req.user.id,
    });

    res.json({ success: true, message: `Order status updated to ${status}!`, order: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
