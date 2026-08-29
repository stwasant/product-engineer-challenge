import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CacheModule } from '@nestjs/cache-manager';
import { redisStore } from 'cache-manager-ioredis-yet';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { UsersModule } from './users/users.module';
import { ProductsModule } from './products/products.module';
import { OrdersModule } from './orders/orders.module';
import { User } from './users/user.entity';
import { Product } from './products/product.entity';
import { Order } from './orders/order.entity';
import { OrderItem } from './orders/order-item.entity';
import { Category } from './products/category.entity';

interface RedisEventSource {
  on(
    event: string,
    listener: (...arguments_: unknown[]) => void,
  ): RedisEventSource;
  quit(): Promise<unknown>;
}

interface LegacyRedisStore {
  get<Value>(key: string): Promise<Value | undefined>;
  set(key: string, value: unknown, ttl?: number): Promise<void>;
  del(key: string): Promise<void>;
  reset(): Promise<void>;
  client: RedisEventSource;
}

@Module({
  imports: [
    ConfigModule.forRoot(),
    TypeOrmModule.forRoot({
      type: 'postgres',
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432', 10),
      username: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD || 'postgres',
      database: process.env.DB_NAME || 'challengedb',
      entities: [User, Product, Order, OrderItem, Category],
      synchronize: true,
    }),
    CacheModule.registerAsync({
      isGlobal: true,
      useFactory: async () => {
        const store = (await redisStore({
          host: process.env.REDIS_HOST || 'localhost',
          port: parseInt(process.env.REDIS_PORT || '6379', 10),
          db: parseInt(process.env.REDIS_DB || '1', 10),
          ttl: 60000,
        })) as unknown as LegacyRedisStore;

        return {
          stores: {
            opts: {},
            get: async (key: string) => store.get(key),
            set: async (key: string, value: unknown, ttl?: number) => {
              await store.set(key, value, ttl);
            },
            delete: async (key: string) => {
              await store.del(key);
              return true;
            },
            clear: async () => {
              await store.reset();
            },
            disconnect: async () => {
              await store.client.quit();
            },
            on: (event: string, listener: (...arguments_: unknown[]) => void) =>
              store.client.on(event, listener),
          },
          ttl: 60000,
        };
      },
    }),
    UsersModule,
    ProductsModule,
    OrdersModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
