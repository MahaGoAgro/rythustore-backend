// Single source of truth for money.
// Prices are ALWAYS computed here from the database, never taken from the browser.
const prisma = require("../config/db");

class CartError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name   = "CartError";
    this.status = status;
  }
}

const MAX_QTY = 99;

// One unit's price: the chosen size's price, otherwise the product's base price.
const unitPriceOf = (item) => (item.variant ? item.variant.price : item.product.price);

// ── Stock rules (one place) ───────────────────────────────────────────
// `stock` null = not tracked, only the inStock switch applies.
// With sizes, the SIZE's stock is what counts; without sizes, the product's.
const stockRecordOf = (item) => (item.variant ? item.variant : item.product);
const isAvailable   = (rec) => !!rec.inStock && (rec.stock == null || rec.stock > 0);
const maxQtyOf      = (rec) => (isAvailable(rec) ? Math.min(MAX_QTY, rec.stock == null ? MAX_QTY : rec.stock) : 0);

// Prices a user's cart. `db` can be the normal client or a transaction client.
const priceCart = async (userId, db = prisma) => {
  const items = await db.cartItem.findMany({
    where:   { userId },
    include: { product: true, variant: true },
    orderBy: { createdAt: "asc" },
  });

  const lines = items.map((item) => {
    const unitPrice = unitPriceOf(item);
    return {
      maxQty:      maxQtyOf(stockRecordOf(item)),
      productId:   item.productId,
      variantId:   item.variant ? item.variant.id   : null,
      variantSize: item.variant ? item.variant.size : null,
      quantity:    item.quantity,
      unitPrice,
      lineTotal:   (Math.round(unitPrice * 100) * item.quantity) / 100,
    };
  });

  // Add up in whole paise so floating-point rounding never touches money.
  const totalPaise = lines.reduce((sum, l) => sum + Math.round(l.unitPrice * 100) * l.quantity, 0);

  const problems = [];
  for (const i of items) {
    const name = `${i.product.name}${i.variant ? ` (${i.variant.size})` : ""}`;
    const rec  = stockRecordOf(i);
    if (!i.product.inStock || !isAvailable(rec))  problems.push(`${name} is out of stock`);
    else if (i.quantity > maxQtyOf(rec))          problems.push(`Only ${maxQtyOf(rec)} of ${name} left. Please reduce the quantity`);
  }

  return { items, lines, totalPaise, total: totalPaise / 100, problems };
};

// Builds the delivery text stored on the order from the user's saved address.
// (Falls back to a plain string only for older frontends that still send one.)
const resolveAddress = async (userId, addressId, legacyText) => {
  if (addressId) {
    const a = await prisma.address.findFirst({ where: { id: String(addressId), userId } });
    if (!a) throw new CartError("Selected address was not found!");
    let phone = a.phone;
    if (!phone) {
      const u = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true } });
      phone = u && u.phone;
    }
    return `${a.label}: ${a.line1}, ${a.city}, ${a.state} - ${a.pincode}` + (phone ? ` | Ph: ${phone}` : "");
  }
  if (typeof legacyText === "string" && legacyText.trim()) return legacyText.trim().slice(0, 500);
  throw new CartError("Delivery address is required!");
};

// Turns the cart into an order, atomically.
// - prices come from priceCart (database), size + price are saved on each order line
// - the cart rows are deleted inside the same transaction, and if another request
//   already consumed them (double tap, replay) everything rolls back
const createOrderFromCart = async ({ userId, address, paymentMode, status, paymentId = null, expectedPaise = null }) => {
  return prisma.$transaction(
    async (tx) => {
      const cart = await priceCart(userId, tx);

      if (cart.lines.length === 0) throw new CartError("Your cart is empty!");
      if (cart.problems.length)    throw new CartError(cart.problems.join(". ") + ".");
      if (expectedPaise !== null && cart.totalPaise !== expectedPaise) {
        throw new CartError("Your cart changed after the payment was started.", 409);
      }

      const order = await tx.order.create({
        data: {
          userId,
          address,
          totalAmount: cart.total,
          status,
          paymentMode,
          paymentId,
          items: {
            create: cart.lines.map((l) => ({
              productId:   l.productId,
              variantId:   l.variantId,
              variantSize: l.variantSize,
              quantity:    l.quantity,
              price:       l.unitPrice,
            })),
          },
        },
        include: { items: { include: { product: true } } },
      });

      // Take the units off the shelf. The guarded update only succeeds if enough are
      // left, so two customers can never both buy the last unit.
      for (const item of cart.items) {
        const rec = stockRecordOf(item);
        if (rec.stock == null) continue;                              // not tracked
        const table = item.variant ? tx.productVariant : tx.product;
        const id    = item.variant ? item.variant.id : item.productId;
        const done  = await table.updateMany({
          where: { id, stock: { gte: item.quantity } },
          data:  { stock: { decrement: item.quantity } },
        });
        if (done.count === 0) {
          throw new CartError(`Sorry, ${item.product.name}${item.variant ? ` (${item.variant.size})` : ""} just sold out or has fewer units left.`, 409);
        }
      }

      const removed = await tx.cartItem.deleteMany({ where: { id: { in: cart.items.map((i) => i.id) } } });
      if (removed.count !== cart.items.length) {
        throw new CartError("This order was already placed.", 409);
      }

      return order;
    },
    { maxWait: 10000, timeout: 15000 }
  );
};

module.exports = { CartError, MAX_QTY, unitPriceOf, stockRecordOf, isAvailable, maxQtyOf, priceCart, resolveAddress, createOrderFromCart };
