require('dotenv').config();

const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('./db');
const { requireAuth } = require('./auth');

const app = express();
const port = Number(process.env.PORT) || 4000;

if (!process.env.DATABASE_URL || !process.env.JWT_SECRET) {
  throw new Error('Укажите DATABASE_URL и JWT_SECRET в файле .env');
}

app.use(cors({ origin: process.env.CLIENT_ORIGIN || 'http://localhost:5500' }));
app.use(express.json({ limit: '20kb' }));

function makeToken(user) {
  return jwt.sign({ id: user.id, email: user.email, name: user.name }, process.env.JWT_SECRET, { expiresIn: '7d' });
}

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.get('/api/products', async (req, res, next) => {
  try {
    const result = await pool.query('SELECT id, name, description, price, image_url, stock FROM products ORDER BY id');
    res.json(result.rows);
  } catch (error) {
    next(error);
  }
});

app.post('/api/auth/register', async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    if (name.length < 2 || name.length > 100) return res.status(400).json({ error: 'Имя должно содержать от 2 до 100 символов.' });
    if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 255) return res.status(400).json({ error: 'Введите корректный email.' });
    if (password.length < 8 || password.length > 72) return res.status(400).json({ error: 'Пароль должен содержать от 8 до 72 символов.' });

    const passwordHash = await bcrypt.hash(password, 12);
    const result = await pool.query(
      'INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id, name, email',
      [name, email, passwordHash]
    );
    const user = result.rows[0];
    res.status(201).json({ user, token: makeToken(user) });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'Аккаунт с таким email уже существует.' });
    next(error);
  }
});

app.post('/api/auth/login', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const result = await pool.query('SELECT id, name, email, password_hash FROM users WHERE email = $1', [email]);
    const user = result.rows[0];

    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'Неверный email или пароль.' });
    }

    const publicUser = { id: user.id, name: user.name, email: user.email };
    res.json({ user: publicUser, token: makeToken(publicUser) });
  } catch (error) {
    next(error);
  }
});

app.get('/api/me', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query('SELECT id, name, email, created_at FROM users WHERE id = $1', [req.user.id]);
    if (!result.rows[0]) return res.status(404).json({ error: 'Пользователь не найден.' });
    res.json(result.rows[0]);
  } catch (error) {
    next(error);
  }
});

app.get('/api/orders', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT o.id, o.total, o.status, o.created_at,
              COALESCE(json_agg(json_build_object('name', i.product_name, 'price', i.price, 'quantity', i.quantity))
                FILTER (WHERE i.id IS NOT NULL), '[]') AS items
       FROM orders o LEFT JOIN order_items i ON i.order_id = o.id
       WHERE o.user_id = $1 GROUP BY o.id ORDER BY o.created_at DESC`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (error) {
    next(error);
  }
});

app.post('/api/orders', requireAuth, async (req, res, next) => {
  const rawItems = req.body.items;
  if (!Array.isArray(rawItems) || rawItems.length < 1 || rawItems.length > 50) {
    return res.status(400).json({ error: 'Корзина пуста или содержит слишком много позиций.' });
  }

  const quantities = new Map();
  for (const item of rawItems) {
    const productId = Number(item.productId);
    const quantity = Number(item.quantity);
    if (!Number.isInteger(productId) || productId < 1 || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      return res.status(400).json({ error: 'Проверьте товары и количество в корзине.' });
    }
    quantities.set(productId, (quantities.get(productId) || 0) + quantity);
  }
  if ([...quantities.values()].some((quantity) => quantity > 99)) {
    return res.status(400).json({ error: 'Для одного товара можно заказать не более 99 штук.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ids = [...quantities.keys()];
    const productsResult = await client.query(
      'SELECT id, name, price, stock FROM products WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE',
      [ids]
    );
    const products = new Map(productsResult.rows.map((product) => [product.id, product]));
    if (products.size !== ids.length) throw Object.assign(new Error('Один из товаров больше не доступен.'), { status: 400 });

    let total = 0;
    const lines = [];
    for (const [productId, quantity] of quantities) {
      const product = products.get(productId);
      if (product.stock < quantity) throw Object.assign(new Error(`Недостаточно товара «${product.name}» на складе.`), { status: 409 });
      const price = Number(product.price);
      total += price * quantity;
      lines.push({ product, quantity, price });
    }

    const orderResult = await client.query(
      "INSERT INTO orders (user_id, total, status) VALUES ($1, $2, 'Принят') RETURNING id, total, status, created_at",
      [req.user.id, total.toFixed(2)]
    );
    const order = orderResult.rows[0];
    for (const line of lines) {
      await client.query(
        'INSERT INTO order_items (order_id, product_id, product_name, price, quantity) VALUES ($1, $2, $3, $4, $5)',
        [order.id, line.product.id, line.product.name, line.price.toFixed(2), line.quantity]
      );
      await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2', [line.quantity, line.product.id]);
    }

    await client.query('COMMIT');
    res.status(201).json({ ...order, items: lines.map((line) => ({ name: line.product.name, price: line.price, quantity: line.quantity })) });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
});

app.use((error, req, res, next) => {
  console.error(error);
  res.status(error.status || 500).json({ error: error.status ? error.message : 'Внутренняя ошибка сервера.' });
});

app.listen(port, () => console.log(`API запущено: http://localhost:${port}`));
