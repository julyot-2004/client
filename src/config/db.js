import 'dotenv/config';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaClient } from '@prisma/client';

// Prisma Client is the only database driver used by the application.
const adapter = new PrismaMariaDb({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'novachat',
  connectionLimit: Number(process.env.DB_CONNECTION_LIMIT || 10),
  acquireTimeout: 10000,
  idleTimeout: 30000
});

export const prisma = new PrismaClient({
  adapter,
  log: process.env.PRISMA_LOG === 'true' ? ['query', 'warn', 'error'] : ['error']
});

// Temporary SQL compatibility layer: legacy route/socket queries still execute
// through Prisma's raw-query API, never through mysql2 or a separate connection.
function isReadQuery(sql) {
  return /^\s*(SELECT|SHOW|DESCRIBE|EXPLAIN)\b/i.test(sql);
}

function normalizeRows(rows) {
  return rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [
    key, typeof value === 'bigint' ? Number(value) : value
  ])));
}

export async function query(sql, params = []) {
  if (isReadQuery(sql)) return normalizeRows(await prisma.$queryRawUnsafe(sql, ...params));
  await prisma.$executeRawUnsafe(sql, ...params);
  return [];
}

export async function withTransaction(callback) {
  return prisma.$transaction(async (tx) => callback({
    execute: async (sql, params = []) => {
      if (isReadQuery(sql)) return normalizeRows(await tx.$queryRawUnsafe(sql, ...params));
      await tx.$executeRawUnsafe(sql, ...params);
      return [];
    }
  }));
}

export async function checkDatabase() {
  await prisma.$connect();
  await prisma.$queryRaw`SELECT 1`;
}

export async function disconnectDatabase() {
  await prisma.$disconnect();
}

export default prisma;
