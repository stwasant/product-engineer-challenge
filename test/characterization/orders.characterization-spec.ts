/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- Jest mocks intentionally emulate external repository and service promises. */
import { Cache } from 'cache-manager';
import { ServiceUnavailableException } from '@nestjs/common';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { OrderItem } from '../../src/orders/order-item.entity';
import { Order, OrderStatus } from '../../src/orders/order.entity';
import { OrdersService } from '../../src/orders/orders.service';
import { Product } from '../../src/products/product.entity';
import { User } from '../../src/users/user.entity';

describe('OrdersService characterization', () => {
  let ordersRepository: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let orderItemsRepository: {
    create: jest.Mock;
    save: jest.Mock;
    findBy: jest.Mock;
  };
  let usersService: { findOne: jest.Mock };
  let productsService: {
    findOne: jest.Mock;
    updateStock: jest.Mock;
  };
  let dataSource: { transaction: jest.Mock };
  let transactionManager: EntityManager;
  let service: OrdersService;

  beforeEach(() => {
    let orderSequence = 0;
    ordersRepository = {
      create: jest.fn((value) => ({ id: ++orderSequence, total: 0, ...value })),
      save: jest.fn(async (value) => value),
      findOne: jest.fn(),
      createQueryBuilder: jest.fn(() => {
        let selectedOrderId = 0;
        const queryBuilder = {
          setLock: jest.fn(() => queryBuilder),
          where: jest.fn((_clause: string, parameters: { id: number }) => {
            selectedOrderId = parameters.id;
            return queryBuilder;
          }),
          getOne: jest.fn(() =>
            ordersRepository.findOne({ where: { id: selectedOrderId } }),
          ),
        };
        return queryBuilder;
      }),
    };
    orderItemsRepository = {
      create: jest.fn((value) => value),
      save: jest.fn(async (value) => value),
      findBy: jest.fn(),
    };
    usersService = {
      findOne: jest.fn(async () => ({ id: 1 })),
    };
    productsService = {
      findOne: jest.fn(),
      updateStock: jest.fn(),
    };

    const usersRepository = {
      findOneBy: jest.fn(({ id }: { id: number }) => usersService.findOne(id)),
    };
    const productsRepository = {
      createQueryBuilder: jest.fn(() => {
        let selectedProductId = 0;
        const queryBuilder = {
          setLock: jest.fn(() => queryBuilder),
          where: jest.fn(
            (_clause: string, parameters: { productId: number }) => {
              selectedProductId = parameters.productId;
              return queryBuilder;
            },
          ),
          getOne: jest.fn(() => productsService.findOne(selectedProductId)),
        };
        return queryBuilder;
      }),
      save: jest.fn(async (products: Product[]) => {
        for (const product of products) {
          await productsService.updateStock(product.id, product.stock);
        }
        return products;
      }),
    };
    transactionManager = {
      getRepository: jest.fn(
        (
          entity:
            | typeof User
            | typeof Product
            | typeof Order
            | typeof OrderItem,
        ) => {
          if (entity === User) {
            return usersRepository;
          }
          if (entity === Product) {
            return productsRepository;
          }
          if (entity === Order) {
            return ordersRepository;
          }
          return orderItemsRepository;
        },
      ),
    } as unknown as EntityManager;
    dataSource = {
      transaction: jest.fn(
        async (work: (manager: EntityManager) => Promise<unknown>) =>
          work(transactionManager),
      ),
    };

    service = new OrdersService(
      ordersRepository as unknown as Repository<Order>,
      orderItemsRepository as unknown as Repository<OrderItem>,
      {} as Cache,
      dataSource as unknown as DataSource,
    );
  });

  it('CS-03 waits for stock persistence before completing order creation', async () => {
    productsService.findOne.mockResolvedValue({
      id: 1,
      name: 'Deferred stock',
      price: 10,
      stock: 5,
    } as Product);

    let releaseStock!: () => void;
    productsService.updateStock.mockReturnValue(
      new Promise<void>((resolve) => {
        releaseStock = resolve;
      }),
    );
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 1 } as Order);

    let completed = false;
    const creation = service
      .create({ userId: 1, items: [{ productId: 1, quantity: 1 }] })
      .then(() => {
        completed = true;
      });

    await new Promise<void>((resolve) => setImmediate(resolve));
    const completedBeforeStock = completed;
    releaseStock();
    await creation;

    expect(completedBeforeStock).toBe(false);
  });

  it('CS-04 rejects one of two orders competing for a single stock unit', async () => {
    const product = {
      id: 1,
      name: 'Single unit',
      price: 10,
      stock: 1,
    } as Product;
    productsService.findOne.mockImplementation(async () => product);
    productsService.updateStock.mockImplementation(
      async (_id: number, stock: number) => {
        product.stock = stock;
        return product;
      },
    );
    jest
      .spyOn(service, 'findOne')
      .mockImplementation(async (id: number) => ({ id }) as Order);

    let transactionQueue = Promise.resolve();
    dataSource.transaction.mockImplementation(
      (work: (manager: EntityManager) => Promise<unknown>) => {
        const result = transactionQueue.then(() => work(transactionManager));
        transactionQueue = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      },
    );

    const results = await Promise.allSettled([
      service.create({ userId: 1, items: [{ productId: 1, quantity: 1 }] }),
      service.create({ userId: 1, items: [{ productId: 1, quantity: 1 }] }),
    ]);

    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
  });

  it('CS-05 bounds persistent payment failures to fewer than ten attempts', async () => {
    jest.useFakeTimers();
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      jest.spyOn(service, 'findOne').mockResolvedValue({
        id: 1,
        total: 10,
        status: OrderStatus.PENDING,
      } as Order);

      const startedAt = Date.now();
      const payment = service.processPayment(1);
      const rejection = payment.catch((error: unknown) => error);
      await jest.runAllTimersAsync();
      const error = await rejection;
      const elapsed = Date.now() - startedAt;

      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect((error as ServiceUnavailableException).getStatus()).toBe(503);
      expect((error as ServiceUnavailableException).message).toBe(
        'Payment service unavailable',
      );
      expect(randomSpy).toHaveBeenCalledTimes(3);
      expect(elapsed).toBe(500);
      expect(ordersRepository.save).not.toHaveBeenCalled();
    } finally {
      randomSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('B3-N01 confirms a payment that succeeds on the first attempt', async () => {
    jest.useFakeTimers();
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const order = {
        id: 1,
        total: 10,
        status: OrderStatus.PENDING,
      } as Order;
      jest.spyOn(service, 'findOne').mockResolvedValue(order);

      const payment = service.processPayment(1);
      await jest.runAllTimersAsync();
      const result = await payment;

      expect(result).toMatchObject({ success: true });
      expect(result.transactionId).toMatch(/^TXN-/);
      expect(randomSpy).toHaveBeenCalledTimes(1);
      expect(order.status).toBe(OrderStatus.CONFIRMED);
      expect(ordersRepository.save).toHaveBeenCalledTimes(1);
    } finally {
      randomSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('CS-06 confirms once when a later payment attempt succeeds', async () => {
    jest.useFakeTimers();
    const randomSpy = jest
      .spyOn(Math, 'random')
      .mockReturnValueOnce(0)
      .mockReturnValue(0.5);
    try {
      const order = {
        id: 1,
        total: 10,
        status: OrderStatus.PENDING,
      } as Order;
      jest.spyOn(service, 'findOne').mockResolvedValue(order);

      const startedAt = Date.now();
      const payment = service.processPayment(1);
      await jest.runAllTimersAsync();
      const result = await payment;

      expect(result).toMatchObject({ success: true });
      expect(randomSpy).toHaveBeenCalledTimes(2);
      expect(Date.now() - startedAt).toBe(300);
      expect(order.status).toBe(OrderStatus.CONFIRMED);
      expect(ordersRepository.save).toHaveBeenCalledTimes(1);
    } finally {
      randomSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('CS-08 returns full details without creating a circular graph', async () => {
    ordersRepository.findOne.mockResolvedValue({
      id: 1,
      user: { id: 1, email: 'user@example.com' },
      items: [],
    });

    const result = await service.getOrderWithFullDetails(1);

    expect(result).toMatchObject({
      id: 1,
    });
    expect(result.user).not.toHaveProperty('latestOrder');
    expect(() => JSON.stringify(result)).not.toThrow();
  });

  it('CS-11 does not leave restored stock when cancellation fails midway', async () => {
    const restoredProducts: number[] = [];
    const order = {
      id: 1,
      status: OrderStatus.PENDING,
      items: [
        { productId: 1, quantity: 1 },
        { productId: 2, quantity: 1 },
      ],
    } as Order;
    ordersRepository.findOne.mockResolvedValue(order);
    orderItemsRepository.findBy.mockResolvedValue(order.items);
    productsService.findOne.mockImplementation(
      async (id: number) =>
        ({
          id,
          stock: 0,
        }) as Product,
    );
    productsService.updateStock.mockImplementation(async (id: number) => {
      if (id === 2) {
        throw new Error('second stock restore failed');
      }
      restoredProducts.push(id);
      return { id, stock: 1 };
    });
    dataSource.transaction.mockImplementation(
      async (work: (manager: EntityManager) => Promise<unknown>) => {
        const snapshot = [...restoredProducts];
        try {
          return await work(transactionManager);
        } catch (error) {
          restoredProducts.splice(0, restoredProducts.length, ...snapshot);
          throw error;
        }
      },
    );

    await expect(service.cancel(1)).rejects.toThrow(
      'second stock restore failed',
    );
    expect(restoredProducts).toEqual([]);
  });
});
