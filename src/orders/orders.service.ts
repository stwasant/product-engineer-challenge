import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Inject,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Order, OrderStatus } from './order.entity';
import { OrderItem } from './order-item.entity';
import { CreateOrderDto } from './dto/create-order.dto';
import { Product } from '../products/product.entity';
import { User } from '../users/user.entity';

const paymentService = {
  async processPayment(
    orderId: number,
    amount: number,
  ): Promise<{ success: boolean; transactionId: string }> {
    void orderId;
    void amount;

    await new Promise((resolve) => setTimeout(resolve, 100));

    if (Math.random() < 0.1) {
      throw new Error('Payment service unavailable');
    }

    return { success: true, transactionId: `TXN-${Date.now()}` };
  },
};

@Injectable()
export class OrdersService {
  private readonly maxPaymentAttempts = 3;
  private readonly paymentRetryDelayMs = 100;

  constructor(
    @InjectRepository(Order)
    private ordersRepository: Repository<Order>,
    @InjectRepository(OrderItem)
    private orderItemsRepository: Repository<OrderItem>,
    @Inject(CACHE_MANAGER)
    private cacheManager: Cache,
    private dataSource: DataSource,
  ) {}

  async findAll(): Promise<Order[]> {
    return this.ordersRepository.find({
      relations: ['user', 'items', 'items.product'],
    });
  }

  async findOne(id: number): Promise<Order> {
    const order = await this.ordersRepository.findOne({
      where: { id },
      relations: ['user', 'items', 'items.product'],
    });
    if (!order) {
      throw new NotFoundException(`Order #${id} not found`);
    }
    return order;
  }

  async findByUser(userId: number): Promise<Order[]> {
    return this.ordersRepository.find({
      where: { userId },
      relations: ['items', 'items.product'],
    });
  }

  async create(createOrderDto: CreateOrderDto): Promise<Order> {
    const orderId = await this.dataSource.transaction(async (manager) => {
      const usersRepository = manager.getRepository(User);
      const productsRepository = manager.getRepository(Product);
      const ordersRepository = manager.getRepository(Order);
      const orderItemsRepository = manager.getRepository(OrderItem);

      const user = await usersRepository.findOneBy({
        id: createOrderDto.userId,
      });
      if (!user) {
        throw new NotFoundException(`User #${createOrderDto.userId} not found`);
      }

      const requestedQuantityByProduct = new Map<number, number>();
      for (const item of createOrderDto.items) {
        requestedQuantityByProduct.set(
          item.productId,
          (requestedQuantityByProduct.get(item.productId) ?? 0) + item.quantity,
        );
      }

      const productsById = new Map<number, Product>();
      const productIds = [...requestedQuantityByProduct.keys()].sort(
        (left, right) => left - right,
      );

      for (const productId of productIds) {
        const product = await productsRepository
          .createQueryBuilder('product')
          .setLock('pessimistic_write')
          .where('product.id = :productId', { productId })
          .getOne();

        if (!product) {
          throw new NotFoundException(`Product #${productId} not found`);
        }

        const requestedQuantity =
          requestedQuantityByProduct.get(productId) ?? 0;
        if (product.stock < requestedQuantity) {
          throw new BadRequestException(`Not enough stock for ${product.name}`);
        }

        productsById.set(productId, product);
      }

      const total = createOrderDto.items.reduce((currentTotal, item) => {
        const product = productsById.get(item.productId);
        if (!product) {
          throw new NotFoundException(`Product #${item.productId} not found`);
        }
        return currentTotal + Number(product.price) * item.quantity;
      }, 0);

      const order = ordersRepository.create({
        userId: user.id,
        status: OrderStatus.PENDING,
        total,
      });
      const savedOrder = await ordersRepository.save(order);

      const orderItems = createOrderDto.items.map((item) => {
        const product = productsById.get(item.productId);
        if (!product) {
          throw new NotFoundException(`Product #${item.productId} not found`);
        }

        return orderItemsRepository.create({
          orderId: savedOrder.id,
          productId: product.id,
          quantity: item.quantity,
          price: product.price,
        });
      });
      await orderItemsRepository.save(orderItems);

      for (const [productId, requestedQuantity] of requestedQuantityByProduct) {
        const product = productsById.get(productId);
        if (!product) {
          throw new NotFoundException(`Product #${productId} not found`);
        }
        product.stock -= requestedQuantity;
      }
      await productsRepository.save([...productsById.values()]);

      return savedOrder.id;
    });

    return this.findOne(orderId);
  }

  async updateStatus(id: number, status: OrderStatus): Promise<Order> {
    const order = await this.findOne(id);
    order.status = status;
    return this.ordersRepository.save(order);
  }

  async processPayment(
    orderId: number,
  ): Promise<{ success: boolean; transactionId: string }> {
    const order = await this.findOne(orderId);

    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= this.maxPaymentAttempts; attempt++) {
      try {
        const result = await paymentService.processPayment(
          orderId,
          Number(order.total),
        );

        if (result.success) {
          order.status = OrderStatus.CONFIRMED;
          await this.ordersRepository.save(order);
          return result;
        }

        lastError = new Error('Payment was not successful');
      } catch (error) {
        lastError =
          error instanceof Error
            ? error
            : new Error('Payment service unavailable');
      }

      if (attempt < this.maxPaymentAttempts) {
        await new Promise((resolve) =>
          setTimeout(resolve, this.paymentRetryDelayMs),
        );
      }
    }

    throw new ServiceUnavailableException(
      lastError?.message ?? 'Payment service unavailable',
    );
  }

  async cancel(id: number): Promise<Order> {
    await this.dataSource.transaction(async (manager) => {
      const ordersRepository = manager.getRepository(Order);
      const orderItemsRepository = manager.getRepository(OrderItem);
      const productsRepository = manager.getRepository(Product);

      const order = await ordersRepository
        .createQueryBuilder('order')
        .setLock('pessimistic_write')
        .where('order.id = :id', { id })
        .getOne();

      if (!order) {
        throw new NotFoundException(`Order #${id} not found`);
      }

      if (order.status !== OrderStatus.PENDING) {
        throw new BadRequestException('Only pending orders can be cancelled');
      }

      const orderItems = await orderItemsRepository.findBy({ orderId: id });
      const restoredQuantityByProduct = new Map<number, number>();
      for (const item of orderItems) {
        restoredQuantityByProduct.set(
          item.productId,
          (restoredQuantityByProduct.get(item.productId) ?? 0) + item.quantity,
        );
      }

      const products: Product[] = [];
      const productIds = [...restoredQuantityByProduct.keys()].sort(
        (left, right) => left - right,
      );
      for (const productId of productIds) {
        const product = await productsRepository
          .createQueryBuilder('product')
          .setLock('pessimistic_write')
          .where('product.id = :productId', { productId })
          .getOne();

        if (!product) {
          throw new NotFoundException(`Product #${productId} not found`);
        }

        product.stock += restoredQuantityByProduct.get(productId) ?? 0;
        products.push(product);
      }

      await productsRepository.save(products);
      order.status = OrderStatus.CANCELLED;
      await ordersRepository.save(order);
    });

    return this.findOne(id);
  }

  async getOrderWithFullDetails(id: number): Promise<Order> {
    const order = await this.ordersRepository.findOne({
      where: { id },
      relations: ['user', 'items', 'items.product', 'items.product.category'],
    });

    if (!order) {
      throw new NotFoundException(`Order #${id} not found`);
    }

    return order;
  }
}
