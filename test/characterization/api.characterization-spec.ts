/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- Supertest response bodies and TypeORM raw query rows are untyped at this integration boundary. */
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Cache } from 'cache-manager';
import Redis from 'ioredis';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../../src/app.module';

describe('API characterization', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let cache: Cache;
  let redis: Redis;
  let otherRedis: Redis;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
    dataSource = app.get(DataSource);
    cache = app.get(CACHE_MANAGER);
    const activeRedisDb = Number(process.env.REDIS_DB || '1');
    redis = new Redis({ host: '127.0.0.1', port: 6379, db: activeRedisDb });
    otherRedis = new Redis({
      host: '127.0.0.1',
      port: 6379,
      db: activeRedisDb === 0 ? 1 : 0,
    });
  });

  beforeEach(async () => {
    await dataSource.query(
      'TRUNCATE TABLE order_items, orders, products, categories, users RESTART IDENTITY CASCADE',
    );
    await cache.clear();
    await redis.flushdb();
    await otherRedis.flushdb();
  });

  afterAll(async () => {
    await app.close();
    await Promise.all([redis.quit(), otherRedis.quit()]);
  });

  async function waitForBlockedProductLocks(
    expectedConnections: number,
  ): Promise<void> {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const [{ count }] = await dataSource.query(
        `SELECT count(*)::int AS count
         FROM pg_stat_activity
         WHERE datname = current_database()
           AND wait_event_type = 'Lock'
           AND query LIKE '%FROM "products" "product"%'`,
      );
      if (count >= expectedConnections) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(
      `Expected ${expectedConnections} order requests to wait on the product lock`,
    );
  }

  it('CS-02 rolls back the complete order when a later item has insufficient stock', async () => {
    const user = await request(app.getHttpServer())
      .post('/users')
      .send({ email: 'rollback@example.com', name: 'Rollback User' })
      .expect(201);
    const available = await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Available', price: 10, stock: 5 })
      .expect(201);
    const unavailable = await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Unavailable', price: 10, stock: 0 })
      .expect(201);

    await request(app.getHttpServer())
      .post('/orders')
      .send({
        userId: user.body.id,
        items: [
          { productId: available.body.id, quantity: 2 },
          { productId: unavailable.body.id, quantity: 1 },
        ],
      })
      .expect(400);

    const [{ count: orders }] = await dataSource.query(
      'SELECT count(*)::int AS count FROM orders',
    );
    const [{ count: items }] = await dataSource.query(
      'SELECT count(*)::int AS count FROM order_items',
    );
    const [{ stock }] = await dataSource.query(
      'SELECT stock FROM products WHERE id = $1',
      [available.body.id],
    );

    expect({ orders, items, stock }).toEqual({ orders: 0, items: 0, stock: 5 });
  });

  it('CS-04 accepts exactly one concurrent order against a single stock unit', async () => {
    const user = await request(app.getHttpServer())
      .post('/users')
      .send({ email: 'concurrency@example.com', name: 'Concurrency User' })
      .expect(201);
    const product = await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Single Unit', price: 10, stock: 1 })
      .expect(201);

    const blocker = dataSource.createQueryRunner();
    await blocker.connect();
    await blocker.startTransaction();
    let blockerReleased = false;
    try {
      await blocker.query('SELECT id FROM products WHERE id = $1 FOR UPDATE', [
        product.body.id,
      ]);

      const payload = {
        userId: user.body.id,
        items: [{ productId: product.body.id, quantity: 1 }],
      };
      const firstOrder = request(app.getHttpServer())
        .post('/orders')
        .send(payload)
        .then((response) => response);
      const secondOrder = request(app.getHttpServer())
        .post('/orders')
        .send(payload)
        .then((response) => response);

      await waitForBlockedProductLocks(2);
      await blocker.commitTransaction();
      blockerReleased = true;

      const responses = await Promise.all([firstOrder, secondOrder]);
      expect(responses.map(({ status }) => status).sort()).toEqual([201, 400]);
    } finally {
      if (!blockerReleased && blocker.isTransactionActive) {
        await blocker.rollbackTransaction();
      }
      await blocker.release();
    }

    const [{ orders, items, sold, stock }] = await dataSource.query(
      `SELECT
         (SELECT count(*)::int FROM orders) AS orders,
         (SELECT count(*)::int FROM order_items) AS items,
         (SELECT coalesce(sum(quantity), 0)::int FROM order_items) AS sold,
         (SELECT stock FROM products WHERE id = $1) AS stock`,
      [product.body.id],
    );
    expect({ orders, items, sold, stock }).toEqual({
      orders: 1,
      items: 1,
      sold: 1,
      stock: 0,
    });
  });

  it('CS-11 rolls back every stock restoration when cancellation fails midway', async () => {
    const user = await request(app.getHttpServer())
      .post('/users')
      .send({ email: 'cancel@example.com', name: 'Cancellation User' })
      .expect(201);
    const firstProduct = await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'First Restore', price: 10, stock: 2 })
      .expect(201);
    const secondProduct = await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Second Restore', price: 10, stock: 2 })
      .expect(201);
    const order = await request(app.getHttpServer())
      .post('/orders')
      .send({
        userId: user.body.id,
        items: [
          { productId: firstProduct.body.id, quantity: 1 },
          { productId: secondProduct.body.id, quantity: 1 },
        ],
      })
      .expect(201);

    const constraintName = 'b1_forced_restore_failure';
    await dataSource.query(
      `ALTER TABLE products
       ADD CONSTRAINT ${constraintName}
       CHECK (id <> ${Number(secondProduct.body.id)} OR stock <= 1)`,
    );
    try {
      await request(app.getHttpServer())
        .post(`/orders/${Number(order.body.id)}/cancel`)
        .expect(500);
    } finally {
      await dataSource.query(
        `ALTER TABLE products DROP CONSTRAINT IF EXISTS ${constraintName}`,
      );
    }

    const products = await dataSource.query(
      'SELECT id, stock FROM products ORDER BY id',
    );
    const [persistedOrder] = await dataSource.query(
      'SELECT status FROM orders WHERE id = $1',
      [order.body.id],
    );
    expect(products).toEqual([
      { id: firstProduct.body.id, stock: 1 },
      { id: secondProduct.body.id, stock: 1 },
    ]);
    expect(persistedOrder.status).toBe('pending');
  });

  it('B1-N01 creates and cancels a valid multi-product order atomically', async () => {
    const user = await request(app.getHttpServer())
      .post('/users')
      .send({ email: 'normal-order@example.com', name: 'Normal Order User' })
      .expect(201);
    const firstProduct = await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Normal First', price: 10, stock: 3 })
      .expect(201);
    const secondProduct = await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Normal Second', price: 5, stock: 5 })
      .expect(201);

    const order = await request(app.getHttpServer())
      .post('/orders')
      .send({
        userId: user.body.id,
        items: [
          { productId: firstProduct.body.id, quantity: 2 },
          { productId: secondProduct.body.id, quantity: 1 },
        ],
      })
      .expect(201);
    expect(Number(order.body.total)).toBe(25);

    const afterCreation = await dataSource.query(
      'SELECT id, stock FROM products ORDER BY id',
    );
    expect(afterCreation).toEqual([
      { id: firstProduct.body.id, stock: 1 },
      { id: secondProduct.body.id, stock: 4 },
    ]);

    const cancellation = await request(app.getHttpServer())
      .post(`/orders/${Number(order.body.id)}/cancel`)
      .expect(201);
    expect(cancellation.body.status).toBe('cancelled');

    const afterCancellation = await dataSource.query(
      'SELECT id, stock FROM products ORDER BY id',
    );
    expect(afterCancellation).toEqual([
      { id: firstProduct.body.id, stock: 3 },
      { id: secondProduct.body.id, stock: 5 },
    ]);
  });

  it('CS-04 validates aggregate quantity for duplicate product lines', async () => {
    const user = await request(app.getHttpServer())
      .post('/users')
      .send({ email: 'duplicates@example.com', name: 'Duplicate Lines User' })
      .expect(201);
    const product = await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Duplicate Line Product', price: 10, stock: 1 })
      .expect(201);

    await request(app.getHttpServer())
      .post('/orders')
      .send({
        userId: user.body.id,
        items: [
          { productId: product.body.id, quantity: 1 },
          { productId: product.body.id, quantity: 1 },
        ],
      })
      .expect(400);

    const [{ orders, items, stock }] = await dataSource.query(
      `SELECT
         (SELECT count(*)::int FROM orders) AS orders,
         (SELECT count(*)::int FROM order_items) AS items,
         (SELECT stock FROM products WHERE id = $1) AS stock`,
      [product.body.id],
    );
    expect({ orders, items, stock }).toEqual({
      orders: 0,
      items: 0,
      stock: 1,
    });
  });

  it('CS-10 rejects a non-numeric order userId before querying PostgreSQL', async () => {
    await request(app.getHttpServer()).get('/orders?userId=abc').expect(400);
  });

  it('CS-10 rejects invalid status and empty order items at the HTTP boundary', async () => {
    await request(app.getHttpServer())
      .patch('/orders/1/status')
      .send({ status: 'not-a-status' })
      .expect(400);
    await request(app.getHttpServer())
      .post('/orders')
      .send({ userId: 1, items: [] })
      .expect(400);
  });

  it('CS-10 rejects missing, empty, and non-integer batch IDs', async () => {
    await request(app.getHttpServer())
      .post('/products/batch')
      .send({})
      .expect(400);
    await request(app.getHttpServer())
      .post('/products/batch')
      .send({ productIds: [] })
      .expect(400);
    await request(app.getHttpServer())
      .post('/products/batch')
      .send({ productIds: [1.5] })
      .expect(400);
  });

  it('CS-10 rejects non-integer order IDs and non-whitelisted properties', async () => {
    await request(app.getHttpServer())
      .post('/orders')
      .send({
        userId: 1.5,
        items: [{ productId: 1, quantity: 1 }],
      })
      .expect(400);
    await request(app.getHttpServer())
      .post('/orders')
      .send({
        userId: 1,
        items: [{ productId: 1.5, quantity: 1 }],
      })
      .expect(400);
    await request(app.getHttpServer())
      .post('/users')
      .send({
        email: 'extra@example.com',
        name: 'Extra Property',
        role: 'admin',
      })
      .expect(400);
  });

  it('CS-07 returns the missing-product error instead of batch success', async () => {
    const product = await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Batch Existing', price: 10, stock: 1 })
      .expect(201);

    const response = await request(app.getHttpServer())
      .post('/products/batch')
      .send({ productIds: [product.body.id, 999999] })
      .expect(404);

    expect(response.body).toMatchObject({
      statusCode: 404,
      message: 'Product #999999 not found',
    });
    expect(response.body.success).not.toBe(true);
  });

  it('B4-N01 preserves valid query, status, and batch response shapes', async () => {
    const user = await request(app.getHttpServer())
      .post('/users')
      .send({ email: 'valid-boundary@example.com', name: 'Valid Boundary' })
      .expect(201);
    const product = await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Valid Boundary Product', price: 10, stock: 2 })
      .expect(201);
    const order = await request(app.getHttpServer())
      .post('/orders')
      .send({
        userId: user.body.id,
        items: [{ productId: product.body.id, quantity: 1 }],
      })
      .expect(201);

    const byUser = await request(app.getHttpServer())
      .get(`/orders?userId=${Number(user.body.id)}`)
      .expect(200);
    const status = await request(app.getHttpServer())
      .patch(`/orders/${Number(order.body.id)}/status`)
      .send({ status: 'confirmed' })
      .expect(200);
    const batch = await request(app.getHttpServer())
      .post('/products/batch')
      .send({ productIds: [product.body.id] })
      .expect(201);

    expect(byUser.body).toHaveLength(1);
    expect(status.body.status).toBe('confirmed');
    expect(batch.body).toEqual({ success: true, processed: 1 });
  });

  it('CS-08 serializes full order details without a user back-reference', async () => {
    const user = await request(app.getHttpServer())
      .post('/users')
      .send({ email: 'full-order@example.com', name: 'Full Order' })
      .expect(201);
    const product = await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Full Order Product', price: 10, stock: 1 })
      .expect(201);
    const order = await request(app.getHttpServer())
      .post('/orders')
      .send({
        userId: user.body.id,
        items: [{ productId: product.body.id, quantity: 1 }],
      })
      .expect(201);

    const response = await request(app.getHttpServer())
      .get(`/orders/${Number(order.body.id)}/full`)
      .expect(200);

    expect(response.body).toMatchObject({
      id: order.body.id,
      user: { id: user.body.id },
    });
    expect(response.body.user).not.toHaveProperty('latestOrder');
  });

  it('CS-09 returns a deep descendant tree for root and leaf categories', async () => {
    const root = await request(app.getHttpServer())
      .post('/categories')
      .send({ name: 'Root Category' })
      .expect(201);
    const child = await request(app.getHttpServer())
      .post('/categories')
      .send({ name: 'Child Category', parentId: root.body.id })
      .expect(201);
    const grandchild = await request(app.getHttpServer())
      .post('/categories')
      .send({ name: 'Grandchild Category', parentId: child.body.id })
      .expect(201);

    const tree = await request(app.getHttpServer())
      .get(`/categories/${Number(root.body.id)}/tree`)
      .expect(200);
    const leaf = await request(app.getHttpServer())
      .get(`/categories/${Number(grandchild.body.id)}/tree`)
      .expect(200);

    expect(tree.body).toEqual({
      id: root.body.id,
      name: 'Root Category',
      children: [
        {
          id: child.body.id,
          name: 'Child Category',
          children: [
            {
              id: grandchild.body.id,
              name: 'Grandchild Category',
              children: [],
            },
          ],
        },
      ],
    });
    expect(leaf.body).toEqual({
      id: grandchild.body.id,
      name: 'Grandchild Category',
      children: [],
    });
  });

  it('B5-N04 terminates missing and cyclic category requests', async () => {
    await request(app.getHttpServer())
      .get('/categories/999999/tree')
      .expect(404);

    const first = await request(app.getHttpServer())
      .post('/categories')
      .send({ name: 'Cycle First' })
      .expect(201);
    const second = await request(app.getHttpServer())
      .post('/categories')
      .send({ name: 'Cycle Second', parentId: first.body.id })
      .expect(201);
    await dataSource.query(
      'UPDATE categories SET parent_id = $1 WHERE id = $2',
      [second.body.id, first.body.id],
    );

    const cycle = await request(app.getHttpServer())
      .get(`/categories/${Number(first.body.id)}/tree`)
      .expect(400);
    expect(cycle.body.message).toBe(
      `Category cycle detected at #${Number(first.body.id)}`,
    );
  });

  it('CS-05 returns 503 after the bounded payment attempts are exhausted', async () => {
    const user = await request(app.getHttpServer())
      .post('/users')
      .send({ email: 'payment@example.com', name: 'Payment User' })
      .expect(201);
    const product = await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Payment Product', price: 10, stock: 1 })
      .expect(201);
    const order = await request(app.getHttpServer())
      .post('/orders')
      .send({
        userId: user.body.id,
        items: [{ productId: product.body.id, quantity: 1 }],
      })
      .expect(201);
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0);

    try {
      const response = await request(app.getHttpServer())
        .post(`/orders/${Number(order.body.id)}/pay`)
        .expect(503);

      expect(response.body).toMatchObject({
        statusCode: 503,
        message: 'Payment service unavailable',
      });
      expect(randomSpy).toHaveBeenCalledTimes(3);
    } finally {
      randomSpy.mockRestore();
    }
  });

  it('CS-13 stores cache entries in Redis instead of an in-memory fallback', async () => {
    await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Redis Product', price: 10, stock: 1 })
      .expect(201);
    await request(app.getHttpServer())
      .get('/products/search?q=Redis')
      .expect(200);

    const activeKeys = await redis.keys('*');
    const resultKey = activeKeys.find((key) =>
      key.startsWith('product-search:'),
    );

    expect(activeKeys).toContain('product-search');
    expect(resultKey).toBeDefined();
    expect(await otherRedis.keys('*')).toEqual([]);
    expect(await redis.pttl(resultKey as string)).toBeGreaterThan(0);
    expect(await redis.pttl(resultKey as string)).toBeLessThanOrEqual(60000);
  });

  it('CS-01 isolates searches and invalidates them after a product mutation', async () => {
    await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Alpha Product', price: 10, stock: 1 })
      .expect(201);
    await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Beta Product', price: 10, stock: 1 })
      .expect(201);

    const alpha = await request(app.getHttpServer())
      .get('/products/search?q=Alpha')
      .expect(200);
    const beta = await request(app.getHttpServer())
      .get('/products/search?q=Beta')
      .expect(200);
    expect(alpha.body.map((product) => product.name)).toEqual([
      'Alpha Product',
    ]);
    expect(beta.body.map((product) => product.name)).toEqual(['Beta Product']);

    const generationBefore = await redis.get('product-search');
    await request(app.getHttpServer())
      .post('/products')
      .send({ name: 'Gamma Product', price: 10, stock: 1 })
      .expect(201);
    const generationAfter = await redis.get('product-search');
    const gamma = await request(app.getHttpServer())
      .get('/products/search?q=Gamma')
      .expect(200);

    expect(generationAfter).not.toBe(generationBefore);
    expect(gamma.body.map((product) => product.name)).toEqual([
      'Gamma Product',
    ]);
  });
});
