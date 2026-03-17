require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const ADMIN_SECRET = process.env.ADMIN_SECRET || 'hugg-admin-2025';

// ── SLOT HELPERS ──

// All valid 15-min slots for validation
function generateAllSlots() {
  const slots = [];
  for (let h = 0; h < 24; h++)
    for (let m = 0; m < 60; m += 15)
      slots.push(`${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`);
  return slots;
}
const ALL_VALID_SLOTS = new Set(generateAllSlots());

// Generate 15-min slots from a nutritionist's time_windows array
// e.g. [{start:"09:00",end:"13:00"},{start:"16:00",end:"18:00"}]
function getSlotsFromWindows(timeWindows) {
  try {
    if (!timeWindows || !Array.isArray(timeWindows) || timeWindows.length === 0) {
      timeWindows = [{ start: '10:00', end: '18:00' }];
    }
    const slots = [];
    for (const w of timeWindows) {
      if (!w || !w.start || !w.end) continue;
      const [sh, sm] = w.start.split(':').map(Number);
      const [eh, em] = w.end.split(':').map(Number);
      if (isNaN(sh) || isNaN(sm) || isNaN(eh) || isNaN(em)) continue;
      let cur = sh * 60 + sm;
      const end = eh * 60 + em;
      if (end <= cur) continue; // skip invalid windows
      while (cur < end) {
        slots.push(`${String(Math.floor(cur/60)).padStart(2,'0')}:${String(cur%60).padStart(2,'0')}`);
        cur += 15;
      }
    }
    if (slots.length === 0) {
      // Ultimate fallback — default business hours
      return ['10:00','10:15','10:30','10:45','11:00','11:15','11:30','11:45',
              '12:00','12:15','12:30','12:45','13:00','13:15','13:30','13:45',
              '14:00','14:15','14:30','14:45','15:00','15:15','15:30','15:45',
              '16:00','16:15','16:30','16:45','17:00','17:15','17:30','17:45'];
    }
    return [...new Set(slots)].sort();
  } catch(e) {
    // Fallback on any error
    return ['10:00','10:15','10:30','10:45','11:00','11:15','11:30','11:45',
            '12:00','12:15','12:30','12:45','13:00','13:15','13:30','13:45',
            '14:00','14:15','14:30','14:45','15:00','15:15','15:30','15:45',
            '16:00','16:15','16:30','16:45','17:00','17:15','17:30','17:45'];
  }
}

// ── DATE HELPER (IST) ──
function getDateString(day) {
  const now = new Date();
  const ist = new Date(now.getTime() + (5.5 * 60 * 60 * 1000));
  if (day === 'tomorrow') ist.setDate(ist.getDate() + 1);
  return ist.toISOString().split('T')[0];
}

// ── HOLIDAY HELPERS ──
async function isHoliday(dateStr, nutritionistId = null) {
  try {
    const { data: global } = await supabase
      .from('holidays').select('id').eq('date', dateStr).is('nutritionist_id', null).limit(1);
    if (global && global.length > 0) return true;
    if (nutritionistId) {
      const { data: specific } = await supabase
        .from('holidays').select('id').eq('date', dateStr).eq('nutritionist_id', nutritionistId).limit(1);
      if (specific && specific.length > 0) return true;
    }
  } catch (e) {}
  return false;
}

async function getHolidayNutritionistIds(dateStr, ids) {
  if (!ids || !ids.length) return new Set();
  try {
    const { data } = await supabase
      .from('holidays').select('nutritionist_id')
      .eq('date', dateStr).in('nutritionist_id', ids);
    return new Set((data || []).map(h => h.nutritionist_id));
  } catch (e) { return new Set(); }
}

// ══════════════════════════════════════════
// SLOTS API
// ══════════════════════════════════════════

app.get('/api/slots', async (req, res) => {
  // Set a response timeout of 25s for Vercel
  res.setTimeout && res.setTimeout(25000);
  try {
    const { product, day = 'today' } = req.query;
    if (!product) return res.status(400).json({ error: 'product is required' });
    const dateStr = getDateString(day);

    // Check global holiday
    const { data: globalHoliday } = await supabase
      .from('holidays').select('id, note').eq('date', dateStr).is('nutritionist_id', null).limit(1);
    if (globalHoliday && globalHoliday.length > 0) {
      return res.json({ date: dateStr, product, holiday: true, holiday_note: globalHoliday[0].note || 'Holiday', slots: [] });
    }

    // Get nutritionists for this product
    const { data: mapped } = await supabase
      .from('product_nutritionist').select('nutritionist_id').eq('product', product);
    const nutritionistIds = (mapped || []).map(m => m.nutritionist_id);

    let nutsQuery;
    if (nutritionistIds.length > 0) {
      nutsQuery = supabase.from('nutritionists').select('id, time_windows').in('id', nutritionistIds).eq('active', true);
    } else {
      nutsQuery = supabase.from('nutritionists').select('id, time_windows').eq('active', true);
    }
    const { data: nutsData } = await nutsQuery;
    const activeNuts = nutsData || [];

    if (!activeNuts.length)
      return res.status(404).json({ error: 'No nutritionists available' });

    const holidayIds = await getHolidayNutritionistIds(dateStr, activeNuts.map(n => n.id));
    const availableNuts = activeNuts.filter(n => !holidayIds.has(n.id));

    if (!availableNuts.length)
      return res.json({ date: dateStr, product, holiday: true, holiday_note: 'All nutritionists are on leave', slots: [] });

    // Build slot map: slot_time -> Set of available nutritionist IDs
    const slotNutMap = {};
    for (const nut of availableNuts) {
      for (const s of getSlotsFromWindows(nut.time_windows)) {
        if (!slotNutMap[s]) slotNutMap[s] = new Set();
        slotNutMap[s].add(nut.id);
      }
    }

    const { data: locks } = await supabase
      .from('slot_locks').select('slot_time, nutritionist_id')
      .in('nutritionist_id', availableNuts.map(n => n.id)).eq('slot_date', dateStr);

    const lockedPerSlot = {};
    (locks || []).forEach(l => {
      if (!lockedPerSlot[l.slot_time]) lockedPerSlot[l.slot_time] = new Set();
      lockedPerSlot[l.slot_time].add(l.nutritionist_id);
    });

    const slots = Object.keys(slotNutMap).sort().map(t => {
      const avail = [...slotNutMap[t]].filter(id => !(lockedPerSlot[t]?.has(id)));
      return { time: t, booked: avail.length === 0 };
    });

    res.json({ date: dateStr, product, holiday: false, slots, pool_size: availableNuts.length });
  } catch (e) {
    console.error('slots error:', e.message);
    res.status(500).json({ error: 'Server error loading slots' });
  }
});

// ══════════════════════════════════════════
// BOOKINGS API
// ══════════════════════════════════════════

app.post('/api/bookings', async (req, res) => {
  try {
    const { customer_name, customer_phone, product, symptoms, stool_type, conditions, slot_time, day = 'today' } = req.body;

    if (!customer_name || !customer_phone || !slot_time || !product)
      return res.status(400).json({ error: 'Missing required fields' });
    if (!/^\d{10}$/.test(customer_phone))
      return res.status(400).json({ error: 'Phone must be 10 digits' });
    if (!ALL_VALID_SLOTS.has(slot_time))
      return res.status(400).json({ error: 'Invalid slot time' });

    const slot_date = getDateString(day);

    const holiday = await isHoliday(slot_date);
    if (holiday) return res.status(409).json({ error: 'This date is a holiday. Please pick another day.' });

    const { data: mapped } = await supabase
      .from('product_nutritionist')
      .select('nutritionist_id, nutritionists(id, name, phone, time_windows)')
      .eq('product', product);

    let pool = (mapped || []).map(m => m.nutritionists).filter(Boolean);

    if (!pool.length) {
      const { data: allNuts } = await supabase.from('nutritionists')
        .select('id, name, phone, time_windows').eq('active', true);
      pool = allNuts || [];
    }
    if (!pool.length)
      return res.status(500).json({ error: 'No nutritionists available' });

    const holidayNutIds = await getHolidayNutritionistIds(slot_date, pool.map(n => n.id));
    const available_pool = pool.filter(n => {
      if (holidayNutIds.has(n.id)) return false;
      return getSlotsFromWindows(n.time_windows).includes(slot_time);
    });

    if (!available_pool.length)
      return res.status(409).json({ error: 'No nutritionists available at this time.' });

    const { data: slotLocks } = await supabase
      .from('slot_locks').select('nutritionist_id')
      .in('nutritionist_id', available_pool.map(n => n.id))
      .eq('slot_date', slot_date).eq('slot_time', slot_time);

    const takenIds = new Set((slotLocks || []).map(l => l.nutritionist_id));
    const available = available_pool.filter(n => !takenIds.has(n.id));

    if (!available.length)
      return res.status(409).json({ error: 'This slot is fully booked. Please pick another time.' });

    const { data: todayBookings } = await supabase
      .from('bookings').select('nutritionist_id')
      .in('nutritionist_id', available.map(n => n.id))
      .eq('slot_date', slot_date);

    const countMap = {};
    (todayBookings || []).forEach(b => {
      countMap[b.nutritionist_id] = (countMap[b.nutritionist_id] || 0) + 1;
    });

    const assigned = available.reduce((least, n) =>
      (countMap[n.id] || 0) < (countMap[least.id] || 0) ? n : least
    , available[0]);

    const { data: booking, error: bookErr } = await supabase
      .from('bookings')
      .insert({
        customer_name, customer_phone, product,
        symptoms: symptoms || [],
        stool_type: stool_type || null,
        conditions: conditions || [],
        nutritionist_id: assigned.id,
        slot_date, slot_time,
        status: 'pending'
      })
      .select().single();

    if (bookErr) return res.status(500).json({ error: bookErr.message });

    const { error: lockErr } = await supabase
      .from('slot_locks')
      .insert({ nutritionist_id: assigned.id, slot_date, slot_time, booking_id: booking.id });

    if (lockErr) {
      await supabase.from('bookings').delete().eq('id', booking.id);
      return res.status(409).json({ error: 'Slot just taken. Please pick another time.' });
    }

    res.status(201).json({
      success: true,
      booking_id: booking.id,
      nutritionist: assigned.name,
      nutritionist_phone: assigned.phone,
      slot_date, slot_time
    });
  } catch (e) {
    console.error('booking error:', e.message);
    res.status(500).json({ error: 'Server error creating booking' });
  }
});

// ══════════════════════════════════════════
// ADMIN ROUTES
// ══════════════════════════════════════════

app.get('/api/admin/:secret/dashboard', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  try {
    const { data: nutritionists } = await supabase.from('nutritionists').select('*').order('id');
    const { data: bookings } = await supabase
      .from('bookings').select('*').neq('status', 'cancelled')
      .order('slot_date', { ascending: true }).order('slot_time', { ascending: true });
    const result = (nutritionists || []).map(n => ({
      ...n, bookings: (bookings || []).filter(b => b.nutritionist_id === n.id)
    }));
    res.json({ nutritionists: result, total_bookings: (bookings || []).length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/admin/:secret/bookings/:id', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const { status, notes } = req.body;
  const allowed = ['pending', 'confirmed', 'completed', 'cancelled'];
  if (status && !allowed.includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const update = {};
  if (status) update.status = status;
  if (notes !== undefined) update.notes = notes;
  const { data, error } = await supabase.from('bookings').update(update).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, booking: data });
});

app.get('/api/admin/:secret/nutritionists', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const { data, error } = await supabase
    .from('nutritionists')
    .select('id,name,phone,email,bio,specialty,time_windows,max_bookings_per_day,working_days,active,created_at')
    .order('id');
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.get('/api/admin/:secret/product-mappings', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const { data, error } = await supabase.from('product_nutritionist').select('nutritionist_id, product');
  if (error) return res.status(500).json({ error: error.message });
  const map = {};
  (data || []).forEach(row => {
    const key = String(row.nutritionist_id);
    if (!map[key]) map[key] = [];
    map[key].push(row.product);
  });
  res.json(map);
});

app.post('/api/admin/:secret/nutritionists', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const { name, phone, email, bio, specialty, max_bookings_per_day, working_days, active, password, products, time_windows } = req.body;
  if (!name) return res.status(400).json({ error: 'Name is required' });
  if (!password) return res.status(400).json({ error: 'Password is required' });

  const { data: nut, error } = await supabase.from('nutritionists').insert({
    name,
    phone: phone || null,
    email: email || null,
    bio: bio || null,
    specialty: specialty || 'general',
    password,
    time_windows: (Array.isArray(time_windows) && time_windows.length) ? time_windows : [{ start: '10:00', end: '18:00' }],
    max_bookings_per_day: max_bookings_per_day || 8,
    working_days: (Array.isArray(working_days) && working_days.length) ? working_days : ['Mon','Tue','Wed','Thu','Fri'],
    active: active !== false
  }).select().single();

  if (error) return res.status(500).json({ error: error.message });

  if (Array.isArray(products) && products.length > 0) {
    await supabase.from('product_nutritionist').insert(
      products.map(p => ({ product: p, nutritionist_id: nut.id }))
    );
  }

  res.status(201).json(nut);
});

app.patch('/api/admin/:secret/nutritionists/:id', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const { products, ...fields } = req.body;

  const update = {};
  const allowed = ['name','phone','email','bio','specialty','time_windows','max_bookings_per_day','working_days','active','password'];
  allowed.forEach(f => {
    if (fields[f] === undefined) return;
    if (fields[f] === '' && !['bio','phone','email'].includes(f)) return;
    update[f] = fields[f];
  });

  const { data, error } = await supabase
    .from('nutritionists').update(update).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });

  if (Array.isArray(products)) {
    await supabase.from('product_nutritionist').delete().eq('nutritionist_id', req.params.id);
    if (products.length > 0) {
      await supabase.from('product_nutritionist').insert(
        products.map(p => ({ product: p, nutritionist_id: parseInt(req.params.id) }))
      );
    }
  }

  res.json(data);
});

app.delete('/api/admin/:secret/nutritionists/:id', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const id = req.params.id;
  try {
    await supabase.from('bookings').update({ nutritionist_id: null }).eq('nutritionist_id', id);
    await supabase.from('slot_locks').delete().eq('nutritionist_id', id);
    await supabase.from('product_nutritionist').delete().eq('nutritionist_id', id);
    await supabase.from('holidays').delete().eq('nutritionist_id', id);
    const { error } = await supabase.from('nutritionists').delete().eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Delete failed' });
  }
});

app.get('/api/admin/:secret/holidays', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const { data, error } = await supabase.from('holidays').select('*').order('date');
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.post('/api/admin/:secret/holidays', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const { date, note, nutritionist_id } = req.body;
  if (!date) return res.status(400).json({ error: 'date is required' });
  const { data, error } = await supabase.from('holidays').insert({
    date, note: note || null, nutritionist_id: nutritionist_id || null
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json(data);
});

app.delete('/api/admin/:secret/holidays/:id', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const { error } = await supabase.from('holidays').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

app.get('/api/admin/:secret/call-summaries', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const { data, error } = await supabase
    .from('call_summaries')
    .select('*, bookings(customer_name, customer_phone, product, nutritionist_id)')
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.post('/api/webhooks/call-summary', async (req, res) => {
  const { booking_id, customer_phone, summary, transcript, duration_minutes, sentiment } = req.body;
  const { data, error } = await supabase.from('call_summaries').insert({
    booking_id: booking_id || null,
    customer_phone: customer_phone || null,
    summary: summary || '',
    transcript: transcript || null,
    duration_minutes: duration_minutes || null,
    sentiment: sentiment || null
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json({ success: true, id: data.id });
});

// ══════════════════════════════════════════
// NUTRITIONIST ROUTES
// ══════════════════════════════════════════

app.post('/api/nutritionist/login', async (req, res) => {
  const { name, password } = req.body;
  if (!name || !password) return res.status(400).json({ error: 'Email and password required' });
  const { data: nuts } = await supabase
    .from('nutritionists')
    .select('id, name, specialty, active, password')
    .ilike('email', name.trim())
    .eq('active', true);
  if (!nuts || nuts.length === 0) return res.status(401).json({ error: 'Email not found' });
  const nut = nuts.find(n => n.password === password);
  if (!nut) return res.status(401).json({ error: 'Incorrect password' });
  res.json({ success: true, id: nut.id, name: nut.name, specialty: nut.specialty });
});

app.get('/api/nutritionist/:id/bookings', async (req, res) => {
  const { id } = req.params;
  const { password } = req.query;
  const { data: nut } = await supabase
    .from('nutritionists').select('id, name, password').eq('id', id).single();
  if (!nut || nut.password !== password) return res.status(403).json({ error: 'Forbidden' });
  const { data: bookings, error } = await supabase
    .from('bookings')
    .select('*, call_summaries(summary, transcript, sentiment, created_at)')
    .eq('nutritionist_id', id)
    .neq('status', 'cancelled')
    .order('slot_date', { ascending: true })
    .order('slot_time', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json(bookings);
});

app.patch('/api/nutritionist/:id/bookings/:bookingId', async (req, res) => {
  const { id } = req.params;
  const { password, status, notes } = req.body;
  const { data: nut } = await supabase
    .from('nutritionists').select('id, password').eq('id', id).single();
  if (!nut || nut.password !== password) return res.status(403).json({ error: 'Forbidden' });
  const allowed = ['pending', 'confirmed', 'completed'];
  const update = {};
  if (status && allowed.includes(status)) update.status = status;
  if (notes !== undefined) update.notes = notes;
  const { data, error } = await supabase
    .from('bookings').update(update)
    .eq('id', req.params.bookingId).eq('nutritionist_id', id)
    .select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, booking: data });
});


// ══════════════════════════════════════════
// SAGEPILOT CUSTOMER ROUTES
// ══════════════════════════════════════════

// SKU → Product mapping
const SKU_TO_PRODUCT = {
  'TG':'Tumgard','TG10':'Tumgard','TG30':'Tumgard',
  'CC':'ColCalm','CC10':'ColCalm','CC30':'ColCalm',
  'MLT':'Mango Leaf Tonic','MLT06H':'Mango Leaf Tonic',
  'KB':'Kalmegh Bitter','KB06':'Kalmegh Bitter','KGB':'Kalmegh Bitter'
};

function getProductFromSkus(allSkus) {
  if (!allSkus) return null;
  const skuList = allSkus.split(',').map(s => s.trim().toUpperCase());
  for (const sku of skuList) {
    const base = sku.replace(/[0-9]/g,'');
    if (SKU_TO_PRODUCT[sku]) return SKU_TO_PRODUCT[sku];
    if (SKU_TO_PRODUCT[base]) return SKU_TO_PRODUCT[base];
  }
  return null;
}

// Auto-assign nutritionist based on product
async function autoAssignNutritionist(product) {
  if (!product) return null;
  try {
    const { data: mapped } = await supabase
      .from('product_nutritionist')
      .select('nutritionist_id, nutritionists(id, name)')
      .eq('product', product);
    const pool = (mapped || []).map(m => m.nutritionists).filter(Boolean);
    if (!pool.length) return null;
    // Pick least busy (fewest sagepilot customers assigned)
    const { data: counts } = await supabase
      .from('sagepilot_customers')
      .select('nutritionist_id')
      .in('nutritionist_id', pool.map(n => n.id));
    const countMap = {};
    (counts || []).forEach(c => {
      countMap[c.nutritionist_id] = (countMap[c.nutritionist_id] || 0) + 1;
    });
    return pool.reduce((least, n) =>
      (countMap[n.id] || 0) < (countMap[least.id] || 0) ? n : least
    , pool[0]);
  } catch (e) { return null; }
}

// ── SAGEPILOT WEBHOOK (n8n posts here) ──
app.post('/api/webhooks/sagepilot', async (req, res) => {
  try {
    const customers = Array.isArray(req.body) ? req.body : [req.body];
    const results = [];

    for (const c of customers) {
      const product = getProductFromSkus(c.all_skus_purchased || c.last_sku);
      const assigned = await autoAssignNutritionist(product);

      // Upsert customer (update if phone matches)
      const { data: existing } = await supabase
        .from('sagepilot_customers')
        .select('id, nutritionist_id')
        .eq('customer_phone', c.customer_phone)
        .limit(1);

      const customerData = {
        sagepilot_id: c.id,
        customer_name: c.customer_name || null,
        customer_phone: c.customer_phone || null,
        customer_email: c.customer_email || null,
        product: product,
        all_skus: c.all_skus_purchased || null,
        total_orders: c.total_orders || 0,
        total_spent: c.total_spent || 0,
        order_history: c.order_history || null,
        health_issues: c.health_issues_history || [],
        sagepilot_context: c.sagepilot_context_history || [],
        status: c.status || 'active',
        last_order_date: c.last_order_date || null,
        updated_at: new Date().toISOString()
      };

      if (existing && existing.length > 0) {
        // Keep existing nutritionist assignment unless not set
        if (!existing[0].nutritionist_id && assigned) {
          customerData.nutritionist_id = assigned.id;
        }
        await supabase
          .from('sagepilot_customers')
          .update(customerData)
          .eq('id', existing[0].id);
        results.push({ phone: c.customer_phone, action: 'updated' });
        // Create task from latest context message
        const nutId = existing[0].nutritionist_id || (assigned ? assigned.id : null);
        const latestCtx = (c.sagepilot_context_history || []).slice(-1)[0];
        if (latestCtx && nutId) {
          await createTaskFromCustomer(
            existing[0].id, nutId,
            c.customer_name, c.customer_phone, product,
            latestCtx.summary, latestCtx.recorded_at
          );
        }
      } else {
        if (assigned) customerData.nutritionist_id = assigned.id;
        const { data: newCust } = await supabase.from('sagepilot_customers').insert(customerData).select().single();
        results.push({ phone: c.customer_phone, action: 'created', assigned_to: assigned?.name });
        // Create task from latest context message
        const latestCtx = (c.sagepilot_context_history || []).slice(-1)[0];
        if (latestCtx && assigned && newCust) {
          await createTaskFromCustomer(
            newCust.id, assigned.id,
            c.customer_name, c.customer_phone, product,
            latestCtx.summary, latestCtx.recorded_at
          );
        }
      }
    }

    res.json({ success: true, processed: results.length, results });
  } catch (e) {
    console.error('sagepilot webhook error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── ADMIN: LIST SAGEPILOT CUSTOMERS ──
app.get('/api/admin/:secret/customers', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  try {
    const { data, error } = await supabase
      .from('sagepilot_customers')
      .select('*, nutritionists(id, name)')
      .order('updated_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── ADMIN: MANUALLY ASSIGN NUTRITIONIST ──
app.patch('/api/admin/:secret/customers/:id', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const { nutritionist_id } = req.body;
  const { data, error } = await supabase
    .from('sagepilot_customers')
    .update({ nutritionist_id })
    .eq('id', req.params.id)
    .select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ── NUTRITIONIST: GET ASSIGNED SAGEPILOT CUSTOMERS ──
app.get('/api/nutritionist/:id/customers', async (req, res) => {
  const { id } = req.params;
  const { password } = req.query;
  const { data: nut } = await supabase
    .from('nutritionists').select('id, name, password').eq('id', id).single();
  if (!nut || nut.password !== password) return res.status(403).json({ error: 'Forbidden' });
  const { data, error } = await supabase
    .from('sagepilot_customers')
    .select('*')
    .eq('nutritionist_id', id)
    .order('updated_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});


// ── CREATE TASK FROM SAGEPILOT MESSAGE ──
// Called internally after saving customer
async function createTaskFromCustomer(customerId, nutritionistId, customerName, customerPhone, product, summary, recordedAt) {
  if (!nutritionistId || !summary) return;
  try {
    // Check if task with same summary already exists (avoid duplicates)
    const { data: existing } = await supabase
      .from('nutritionist_tasks')
      .select('id')
      .eq('customer_id', customerId)
      .eq('summary', summary)
      .limit(1);
    if (existing && existing.length > 0) return; // already exists

    await supabase.from('nutritionist_tasks').insert({
      nutritionist_id: nutritionistId,
      customer_id: customerId,
      customer_name: customerName,
      customer_phone: customerPhone,
      product: product,
      summary: summary,
      recorded_at: recordedAt || new Date().toISOString(),
      status: 'pending'
    });
  } catch (e) {
    console.error('createTask error:', e.message);
  }
}

// ── NUTRITIONIST: GET TASKS ──
app.get('/api/nutritionist/:id/tasks', async (req, res) => {
  const { id } = req.params;
  const { password, show_done } = req.query;
  const { data: nut } = await supabase
    .from('nutritionists').select('id, password').eq('id', id).single();
  if (!nut || nut.password !== password) return res.status(403).json({ error: 'Forbidden' });

  let query = supabase
    .from('nutritionist_tasks')
    .select('*')
    .eq('nutritionist_id', id)
    .order('recorded_at', { ascending: false });

  if (show_done !== 'true') {
    query = query.eq('status', 'pending');
  }

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ── NUTRITIONIST: MARK TASK DONE ──
app.patch('/api/nutritionist/:id/tasks/:taskId', async (req, res) => {
  const { id } = req.params;
  const { password, status } = req.body;
  const { data: nut } = await supabase
    .from('nutritionists').select('id, password').eq('id', id).single();
  if (!nut || nut.password !== password) return res.status(403).json({ error: 'Forbidden' });

  const { data, error } = await supabase
    .from('nutritionist_tasks')
    .update({ status: status || 'done', updated_at: new Date().toISOString() })
    .eq('id', req.params.taskId)
    .eq('nutritionist_id', id)
    .select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, task: data });
});

// ── ADMIN: VIEW ALL TASKS ──
app.get('/api/admin/:secret/tasks', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const { data, error } = await supabase
    .from('nutritionist_tasks')
    .select('*, nutritionists(name)')
    .order('recorded_at', { ascending: false })
    .limit(200);
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});


// ══════════════════════════════════════════
// TASK ROUTES
// ══════════════════════════════════════════

// Admin: get all tasks
app.get('/api/admin/:secret/tasks', async (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const { data, error } = await supabase
    .from('nutritionist_tasks')
    .select('*, nutritionists(name)')
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Nutritionist: get their tasks
app.get('/api/nutritionist/:id/tasks', async (req, res) => {
  const { id } = req.params;
  const { password } = req.query;
  const { data: nut } = await supabase
    .from('nutritionists').select('id, password').eq('id', id).single();
  if (!nut || nut.password !== password) return res.status(403).json({ error: 'Forbidden' });
  const { data, error } = await supabase
    .from('nutritionist_tasks')
    .select('*')
    .eq('nutritionist_id', id)
    .order('status', { ascending: true }) // pending first
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Nutritionist: update task (mark done / add note)
app.patch('/api/nutritionist/:id/tasks/:taskId', async (req, res) => {
  const { id } = req.params;
  const { password, status, note } = req.body;
  const { data: nut } = await supabase
    .from('nutritionists').select('id, password').eq('id', id).single();
  if (!nut || nut.password !== password) return res.status(403).json({ error: 'Forbidden' });
  const update = {};
  if (status) update.status = status;
  if (note !== undefined) update.note = note;
  const { data, error } = await supabase
    .from('nutritionist_tasks').update(update)
    .eq('id', req.params.taskId).eq('nutritionist_id', id)
    .select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, task: data });
});

// ── SERVE HTML ──
app.get('/admin/:secret', (req, res) => {
  if (req.params.secret !== ADMIN_SECRET) return res.status(403).send('<h1>403 Forbidden</h1>');
  res.sendFile(path.join(__dirname, '../public/admin.html'));
});

app.get('/nutritionist', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/nutritionist.html'));
});

app.get('/api/health', (_, res) => res.json({ status: 'ok', ts: new Date() }));

const PORT = process.env.PORT || 3000;
if (process.env.NODE_ENV !== 'production') {
  app.listen(PORT, () => console.log(`🌿 Hugg API running on port ${PORT}`));
}

module.exports = app;