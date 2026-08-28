const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res) => {
    const [rows] = await pool.query(
        'SELECT full_name AS name, age, phone, email, city, emergency_contact AS emergency, photo FROM profiles WHERE user_id = ?',
        [req.user.id]
    );
    res.json(rows[0] || {});
});

router.put('/', async (req, res) => {
    const { name, age, phone, email, city, emergency, photo } = req.body;
    await pool.query(
        `INSERT INTO profiles (user_id, full_name, age, phone, email, city, emergency_contact, photo)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE full_name=?, age=?, phone=?, email=?, city=?, emergency_contact=?, photo=?`,
        [req.user.id, name, age || null, phone, email, city, emergency, photo || null,
            name, age || null, phone, email, city, emergency, photo || null]
    );
    res.json({ ok: true });
});

module.exports = router;
