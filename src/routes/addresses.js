const express = require("express");
const prisma  = require("../config/db");
const { protect } = require("../middleware/auth");

const router = express.Router();
router.use(protect);

const MAX_ADDRESSES = 10;

// Store the text exactly as typed (trimmed). We do NOT HTML-escape on the way in:
// escaping belongs at display time, otherwise "4-56/2" is saved as "4-56&#x2F;2".
// Instead we reject angle brackets, which an address never needs.
const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

const normalizePhone = (raw) => {
  let p = String(raw ?? "").replace(/[\s()-]/g, "");
  if (/^\+91\d{10}$/.test(p))      p = p.slice(3);
  else if (/^91\d{10}$/.test(p))   p = p.slice(2);
  else if (/^0\d{10}$/.test(p))    p = p.slice(1);
  return p;
};

// ── GET /api/addresses ─────────────────────────
router.get("/", async (req, res) => {
  try {
    const addresses = await prisma.address.findMany({ where: { userId: req.user.id } });
    res.json({ success: true, addresses });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── POST /api/addresses ────────────────────────
router.post("/", async (req, res) => {
  try {
    const label   = clean(req.body.label,   40);
    const line1   = clean(req.body.line1,   200);
    const city    = clean(req.body.city,    80);
    const state   = clean(req.body.state,   80);
    const pincode = clean(req.body.pincode, 6);
    const phone   = normalizePhone(req.body.phone);

    if (!label || !line1 || !city || !state || !pincode || !phone) {
      return res.status(400).json({ success: false, message: "Please fill all fields!" });
    }
    if (/[<>]/.test(label + line1 + city + state)) {
      return res.status(400).json({ success: false, message: "Please remove < and > characters from the address." });
    }
    if (!/^[1-9]\d{5}$/.test(pincode)) {
      return res.status(400).json({ success: false, message: "Pincode must be 6 digits." });
    }
    if (!/^[6-9]\d{9}$/.test(phone)) {
      return res.status(400).json({ success: false, message: "Enter a valid 10-digit mobile number." });
    }

    const count = await prisma.address.count({ where: { userId: req.user.id } });
    if (count >= MAX_ADDRESSES) {
      return res.status(400).json({ success: false, message: `You can save up to ${MAX_ADDRESSES} addresses. Delete one first.` });
    }

    const address = await prisma.address.create({
      data: { userId: req.user.id, label, line1, city, state, pincode, phone },
    });

    res.status(201).json({ success: true, address });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── DELETE /api/addresses/:id ──────────────────
router.delete("/:id", async (req, res) => {
  try {
    const result = await prisma.address.deleteMany({ where: { id: req.params.id, userId: req.user.id } });
    if (result.count === 0) {
      return res.status(404).json({ success: false, message: "Address not found!" });
    }
    res.json({ success: true, message: "Address deleted!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
