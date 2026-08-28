const express = require('express');
const pool = require('../db/pool');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth, requireRole('counselor'));

// GET /api/patients - all of this counsellor's patients, each with their mood history embedded
router.get('/', async (req, res) => {
    const [patients] = await pool.query(
        'SELECT id, name, age, notes, flagged, session_time AS sessionTime FROM patients WHERE counselor_id = ? ORDER BY name ASC',
        [req.user.id]
    );
    if (!patients.length) return res.json([]);

    const ids = patients.map(p => p.id);
    const [history] = await pool.query(
        `SELECT patient_id AS patientId, entry_date AS date, mood, tags
         FROM patient_mood_history WHERE patient_id IN (?) ORDER BY entry_date ASC`,
        [ids]
    );

    const byPatient = {};
    history.forEach(h => {
        (byPatient[h.patientId] = byPatient[h.patientId] || []).push({ date: h.date, mood: h.mood, tags: h.tags });
    });
    patients.forEach(p => { p.moodHistory = byPatient[p.id] || []; p.flagged = !!p.flagged; });

    res.json(patients);
});

// POST /api/patients - add a new patient, with an optional initial mood entry
router.post('/', async (req, res) => {
    const { name, age, initialMood } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required.' });

    const [result] = await pool.query(
        'INSERT INTO patients (counselor_id, name, age, notes, flagged) VALUES (?, ?, ?, "", FALSE)',
        [req.user.id, name, age || null]
    );

    if (initialMood !== undefined) {
        await pool.query(
            'INSERT INTO patient_mood_history (patient_id, entry_date, mood, tags) VALUES (?, NOW(), ?, ?)',
            [result.insertId, initialMood, JSON.stringify([])]
        );
    }
    res.status(201).json({ id: result.insertId });
});

// PUT /api/patients/:id - update notes / flagged status
router.put('/:id', async (req, res) => {
    const { notes, flagged } = req.body;
    const [result] = await pool.query(
        'UPDATE patients SET notes = COALESCE(?, notes), flagged = COALESCE(?, flagged) WHERE id = ? AND counselor_id = ?',
        [notes ?? null, flagged === undefined ? null : !!flagged, req.params.id, req.user.id]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Patient not found.' });
    res.json({ ok: true });
});

// DELETE /api/patients/:id
router.delete('/:id', async (req, res) => {
    const [result] = await pool.query('DELETE FROM patients WHERE id = ? AND counselor_id = ?', [req.params.id, req.user.id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Patient not found.' });
    res.json({ ok: true });
});

module.exports = router;
