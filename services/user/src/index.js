import express from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { HttpError, createCache, createPool, createRedis, env, parse, startService, userId } from '@tm/shared';
import { hashPassword, verifyPassword } from './password.js';

const JWT_SECRET = env('JWT_SECRET');
const PROFILE_TTL_SECONDS = 300;
const db = createPool();
const redis = createRedis();
const cached = createCache(redis);

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const registration = z.object({
  email,
  name: z.string().trim().min(1).max(100),
  password: z.string().min(8).max(128),
  photo: z.url({ protocol: /^https$/ }).max(2048).optional(),
});
const credentials = z.object({ email, password: z.string().max(128) });

const session = (user) => ({ user, token: jwt.sign({}, JWT_SECRET, { subject: user.id, expiresIn: '12h' }) });

// Verified against when the email is unknown, so response time does not reveal who has an account.
const decoyHash = await hashPassword('decoy');

startService({
  name: 'user-service',
  onShutdown: () => Promise.all([db.end(), redis.quit()]),
  routes(app) {
    app.use(express.json({ limit: '10kb' }));

    app.post('/user/register', async (req, res) => {
      const input = parse(registration, req.body);
      const { rows } = await db.query(
        `INSERT INTO users (email, name, photo, password_hash) VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO NOTHING RETURNING id, email, name, photo`,
        [input.email, input.name, input.photo ?? null, await hashPassword(input.password)],
      );
      if (!rows[0]) throw new HttpError(409, 'EMAIL_TAKEN', 'That email is already registered');
      res.status(201).json(session(rows[0]));
    });

    app.post('/user/login', async (req, res) => {
      const input = parse(credentials, req.body);
      const { rows } = await db.query('SELECT id, email, name, photo, password_hash FROM users WHERE email = $1', [input.email]);
      const { password_hash: hash = decoyHash, ...user } = rows[0] ?? {};
      const matches = await verifyPassword(input.password, hash);
      if (!rows[0] || !matches) throw new HttpError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
      res.json(session(user));
    });

    app.get('/user/me', async (req, res) => {
      const id = userId(req);
      const user = await cached(`cache:user:${id}`, PROFILE_TTL_SECONDS, async () => {
        const { rows } = await db.query('SELECT id, email, name, photo FROM users WHERE id = $1', [id]);
        return rows[0];
      });
      if (!user) throw new HttpError(404, 'NOT_FOUND', 'User not found');
      res.json(user);
    });
  },
});
