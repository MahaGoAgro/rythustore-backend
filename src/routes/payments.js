const express  = require("express");
const Razorpay = require("razorpay");
const crypto   = require("crypto");
const prisma   = require("../config/db");
const { protect } = require("../middleware/auth");
const log      = require("../utils/logger");
const { priceCart, createOrderFromCart, resolveAddress, CartError } = require("../utils/pricing");

const router = express.Router();

const getRazorpay = () => {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    throw new Error("Razorpay keys not configured!");
  }
  return new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
};

// ── POST /api/payments/create-order ────────────
// The amount is computed HERE from the user's cart. The browser sends nothing.
router.post("/create-order", protect, async (req, res) => {
  try {
    const razorpay = getRazorpay();
    const cart = await priceCart(req.user.id);

    if (cart.lines.length === 0) return res.status(400).json({ success: false, message: "Your cart is empty!" });
    if (cart.problems.length)    return res.status(400).json({ success: false, message: cart.problems.join(". ") + "." });
    if (cart.totalPaise < 100)   return res.status(400).json({ success: false, message: "Order total is too low for online payment." });

    const rzOrder = await razorpay.orders.create({
      amount:   cart.totalPaise,
      currency: "INR",
      receipt:  `rcpt_${Date.now()}`,
      notes:    { userId: req.user.id },      // lets /verify prove who this payment belongs to
    });

    log.payment("PAYMENT_ORDER_CREATED", { userId: req.user.id, amountPaise: cart.totalPaise, razorpayOrderId: rzOrder.id });

    res.json({ success: true, orderId: rzOrder.id, amount: rzOrder.amount, currency: rzOrder.currency, keyId: process.env.RAZORPAY_KEY_ID });
  } catch (err) {
    log.error("PAYMENT_CREATE_ERROR", err);
    res.status(500).json({ success: false, message: "Could not create payment order!" });
  }
});

// ── POST /api/payments/verify ──────────────────
router.post("/verify", protect, async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature, addressId, address } = req.body;

  try {
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: "Payment verification data missing!" });
    }

    // 1. Signature proves Razorpay really processed this payment.
    const expected = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`).digest("hex");
    const a = Buffer.from(expected);
    const b = Buffer.from(String(razorpay_signature));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      log.security("PAYMENT_SIGNATURE_MISMATCH", { userId: req.user.id, razorpay_order_id });
      return res.status(400).json({ success: false, message: "Payment verification failed!" });
    }

    // 2. Same payment already turned into an order (network retry / replay)?
    const findByPayment = () => prisma.order.findUnique({
      where: { paymentId: razorpay_payment_id },
      include: { items: { include: { product: true } } },
    });
    const already = await findByPayment();
    if (already) {
      if (already.userId === req.user.id) {
        return res.json({ success: true, message: "Order already confirmed.", order: already });
      }
      log.security("PAYMENT_REPLAY_OTHER_USER", { userId: req.user.id, paymentId: razorpay_payment_id });
      return res.status(409).json({ success: false, message: "This payment was already used." });
    }

    // 3. Ask Razorpay what this payment was FOR: who, and how much.
    const rzOrder = await getRazorpay().orders.fetch(razorpay_order_id);
    if (!rzOrder || !rzOrder.notes || rzOrder.notes.userId !== req.user.id || rzOrder.currency !== "INR") {
      log.security("PAYMENT_ORDER_MISMATCH", { userId: req.user.id, razorpay_order_id });
      return res.status(403).json({ success: false, message: "Payment does not belong to your account." });
    }

    // 4. Build the order from the server-side cart; it must match what was paid.
    const addressText = await resolveAddress(req.user.id, addressId, address);
    let order;
    try {
      order = await createOrderFromCart({
        userId:        req.user.id,
        address:       addressText,
        paymentMode:   "ONLINE",
        status:        "CONFIRMED",
        paymentId:     razorpay_payment_id,
        expectedPaise: Number(rzOrder.amount),
      });
    } catch (err) {
      // Two verify calls racing: the other one won, so just return its order.
      const dup = await findByPayment();
      if (dup && dup.userId === req.user.id) {
        return res.json({ success: true, message: "Order already confirmed.", order: dup });
      }
      if (err instanceof CartError) {
        // Money was taken but we could not build the order: needs a human.
        log.payment("PAYMENT_NEEDS_ATTENTION", {
          userId: req.user.id, paymentId: razorpay_payment_id, razorpayOrderId: razorpay_order_id, reason: err.message,
        });
        return res.status(409).json({
          success: false,
          message: `Your payment ${razorpay_payment_id} was received, but we could not confirm the order: ${err.message} Please contact us with this payment ID.`,
        });
      }
      throw err;
    }

    log.payment("PAYMENT_VERIFIED", { userId: req.user.id, paymentId: razorpay_payment_id, amount: order.totalAmount, orderId: order.id });
    res.json({ success: true, message: "Payment verified and order placed!", order });
  } catch (err) {
    if (err instanceof CartError) return res.status(err.status).json({ success: false, message: err.message });
    log.error("PAYMENT_VERIFY_ERROR", err);
    res.status(500).json({ success: false, message: "Payment verification failed!" });
  }
});

module.exports = router;
