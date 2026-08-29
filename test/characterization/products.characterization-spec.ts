/* eslint-disable @typescript-eslint/require-await -- Jest async mocks model repository promises. */
import { Cache } from 'cache-manager';
import { Repository } from 'typeorm';
import { Category } from '../../src/products/category.entity';
import { Product } from '../../src/products/product.entity';
import { ProductsService } from '../../src/products/products.service';

describe('ProductsService characterization', () => {
  let productsRepository: {
    find: jest.Mock;
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    remove: jest.Mock;
  };
  let categoriesRepository: { find: jest.Mock; findOne: jest.Mock };
  let cacheValues: Map<string, unknown>;
  let cache: Cache;
  let service: ProductsService;

  beforeEach(() => {
    productsRepository = {
      find: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn((product) => product as Product),
      save: jest.fn(async (product) => product as Product),
      remove: jest.fn(async (product) => product as Product),
    };
    categoriesRepository = {
      find: jest.fn(),
      findOne: jest.fn(),
    };
    cacheValues = new Map<string, unknown>();
    cache = {
      get: jest.fn(async (key: string) => cacheValues.get(key)),
      set: jest.fn(async (key: string, value: unknown) => {
        cacheValues.set(key, value);
        return value;
      }),
      del: jest.fn(async (key: string) => cacheValues.delete(key)),
    } as unknown as Cache;
    service = new ProductsService(
      productsRepository as unknown as Repository<Product>,
      categoriesRepository as unknown as Repository<Category>,
      cache,
    );
  });

  it('CS-01 returns results for the requested query instead of a previous query', async () => {
    productsRepository.find.mockResolvedValue([
      { id: 1, name: 'Alpha Product', description: 'alpha' } as Product,
      { id: 2, name: 'Beta Product', description: 'beta' } as Product,
    ]);

    await service.searchProducts('Alpha');
    const betaResults = await service.searchProducts('Beta');

    expect(betaResults.map((product) => product.name)).toEqual([
      'Beta Product',
    ]);
  });

  it('B2-N01 reuses the same cache entry for normalized equivalent queries', async () => {
    productsRepository.find.mockResolvedValue([
      { id: 1, name: 'Alpha Product', description: 'alpha' } as Product,
    ]);

    const firstResults = await service.searchProducts('Alpha');
    const normalizedResults = await service.searchProducts(' alpha ');

    expect(normalizedResults).toEqual(firstResults);
    expect(productsRepository.find).toHaveBeenCalledTimes(1);
  });

  it('CS-01 rotates the search generation after creating a product', async () => {
    const products = [
      { id: 1, name: 'Alpha Product', description: 'alpha' } as Product,
    ];
    productsRepository.find.mockImplementation(async () => products);
    productsRepository.save.mockImplementation(async (product: Product) => {
      const savedProduct = { ...product, id: products.length + 1 } as Product;
      products.push(savedProduct);
      return savedProduct;
    });

    await service.searchProducts('Gamma');
    const generationBefore = cacheValues.get('product-search');
    await service.create({
      name: 'Gamma Product',
      price: 10,
      stock: 1,
    });
    const generationAfter = cacheValues.get('product-search');
    const gammaResults = await service.searchProducts('Gamma');

    expect(generationAfter).not.toBe(generationBefore);
    expect(gammaResults.map((product) => product.name)).toEqual([
      'Gamma Product',
    ]);
  });

  it('B2-N02 rotates the search generation after removing a product', async () => {
    const products = [
      { id: 1, name: 'Alpha Product', description: 'alpha' } as Product,
    ];
    productsRepository.find.mockImplementation(async () => products);
    productsRepository.remove.mockImplementation(async () => {
      products.splice(0, products.length);
      return {} as Product;
    });
    jest.spyOn(service, 'findOne').mockResolvedValue(products[0]);

    await service.searchProducts('Alpha');
    const generationBefore = cacheValues.get('product-search');
    await service.remove(1);
    const generationAfter = cacheValues.get('product-search');
    const alphaResults = await service.searchProducts('Alpha');

    expect(generationAfter).not.toBe(generationBefore);
    expect(alphaResults).toEqual([]);
  });

  it('CS-07 does not report success when a batch item fails', async () => {
    jest.spyOn(service, 'findOne').mockImplementation(async (id: number) => {
      if (id === 999999) {
        throw new Error('missing product');
      }
      return { id, updatedAt: new Date() } as Product;
    });

    await expect(service.processProductBatch([1, 999999])).rejects.toThrow(
      'missing product',
    );
  });

  it('CS-09 builds a parent-child tree without traversing an unloaded parent', async () => {
    const root = {
      id: 1,
      name: 'Root',
      parentId: null,
    } as Category;
    const child = {
      id: 2,
      name: 'Child',
      parentId: 1,
    } as Category;
    categoriesRepository.find.mockResolvedValue([root, child]);

    await expect(service.getCategoryTree(1)).resolves.toEqual({
      id: 1,
      name: 'Root',
      children: [{ id: 2, name: 'Child', children: [] }],
    });
  });

  it('B5-N01 builds a deep descendant tree and supports a leaf root', async () => {
    categoriesRepository.find.mockResolvedValue([
      { id: 1, name: 'Root', parentId: null } as Category,
      { id: 2, name: 'Child', parentId: 1 } as Category,
      { id: 3, name: 'Grandchild', parentId: 2 } as Category,
    ]);

    await expect(service.getCategoryTree(1)).resolves.toEqual({
      id: 1,
      name: 'Root',
      children: [
        {
          id: 2,
          name: 'Child',
          children: [{ id: 3, name: 'Grandchild', children: [] }],
        },
      ],
    });
    await expect(service.getCategoryTree(3)).resolves.toEqual({
      id: 3,
      name: 'Grandchild',
      children: [],
    });
  });

  it('B5-N02 returns not found for an absent category', async () => {
    categoriesRepository.find.mockResolvedValue([]);

    await expect(service.getCategoryTree(999999)).rejects.toThrow(
      'Category #999999 not found',
    );
  });

  it('B5-N03 rejects a cyclic category graph deterministically', async () => {
    categoriesRepository.find.mockResolvedValue([
      { id: 1, name: 'First', parentId: 2 } as Category,
      { id: 2, name: 'Second', parentId: 1 } as Category,
    ]);

    await expect(service.getCategoryTree(1)).rejects.toThrow(
      'Category cycle detected at #1',
    );
  });
});
