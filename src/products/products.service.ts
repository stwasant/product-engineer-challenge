import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Inject,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Product } from './product.entity';
import { Category } from './category.entity';
import { CreateProductDto, CreateCategoryDto } from './dto/create-product.dto';

const PRODUCT_SEARCH_GENERATION_KEY = 'product-search';
const PRODUCT_SEARCH_TTL_MS = 60000;

export interface CategoryTreeNode {
  id: number;
  name: string;
  children: CategoryTreeNode[];
}

@Injectable()
export class ProductsService {
  constructor(
    @InjectRepository(Product)
    private productsRepository: Repository<Product>,
    @InjectRepository(Category)
    private categoriesRepository: Repository<Category>,
    @Inject(CACHE_MANAGER)
    private cacheManager: Cache,
  ) {}

  async findAll(): Promise<Product[]> {
    return this.productsRepository.find({ relations: ['category'] });
  }

  async findOne(id: number): Promise<Product> {
    const product = await this.productsRepository.findOne({
      where: { id },
      relations: ['category'],
    });
    if (!product) {
      throw new NotFoundException(`Product #${id} not found`);
    }
    return product;
  }

  async create(createProductDto: CreateProductDto): Promise<Product> {
    const product = this.productsRepository.create(createProductDto);
    const savedProduct = await this.productsRepository.save(product);
    await this.rotateProductSearchGeneration();
    return savedProduct;
  }

  async updateStock(id: number, quantity: number): Promise<Product> {
    const product = await this.findOne(id);
    product.stock = quantity;
    return this.productsRepository.save(product);
  }

  async remove(id: number): Promise<void> {
    const product = await this.findOne(id);
    await this.productsRepository.remove(product);
    await this.rotateProductSearchGeneration();
  }

  private async rotateProductSearchGeneration(): Promise<string> {
    const generation = randomUUID();
    await this.cacheManager.set(
      PRODUCT_SEARCH_GENERATION_KEY,
      generation,
      PRODUCT_SEARCH_TTL_MS,
    );
    return generation;
  }

  private async getProductSearchGeneration(): Promise<string> {
    const generation = await this.cacheManager.get<string>(
      PRODUCT_SEARCH_GENERATION_KEY,
    );
    return generation ?? this.rotateProductSearchGeneration();
  }

  async searchProducts(query: string): Promise<Product[]> {
    const normalizedQuery = query.trim().toLowerCase();
    const generation = await this.getProductSearchGeneration();
    const cacheKey = `${PRODUCT_SEARCH_GENERATION_KEY}:${generation}:${encodeURIComponent(normalizedQuery)}`;
    const cached = await this.cacheManager.get<Product[]>(cacheKey);
    if (cached !== undefined && cached !== null) {
      return cached;
    }

    const products = await this.productsRepository.find();
    const results = products.filter(
      (p) =>
        p.name.toLowerCase().includes(normalizedQuery) ||
        (p.description || '').toLowerCase().includes(normalizedQuery),
    );

    await this.cacheManager.set(cacheKey, results, PRODUCT_SEARCH_TTL_MS);
    return results;
  }

  async findAllCategories(): Promise<Category[]> {
    return this.categoriesRepository.find({
      relations: ['parent', 'children'],
    });
  }

  async findCategory(id: number): Promise<Category> {
    const category = await this.categoriesRepository.findOne({
      where: { id },
      relations: ['parent', 'children', 'products'],
    });
    if (!category) {
      throw new NotFoundException(`Category #${id} not found`);
    }
    return category;
  }

  async createCategory(dto: CreateCategoryDto): Promise<Category> {
    const category = this.categoriesRepository.create(dto);
    return this.categoriesRepository.save(category);
  }

  async getCategoryTree(categoryId: number): Promise<CategoryTreeNode> {
    const categories = await this.categoriesRepository.find({
      order: { id: 'ASC' },
    });
    const category = categories.find(({ id }) => id === categoryId);
    if (!category) {
      throw new NotFoundException(`Category #${categoryId} not found`);
    }

    const childrenByParentId = new Map<number, Category[]>();
    for (const currentCategory of categories) {
      if (currentCategory.parentId === null) {
        continue;
      }
      const children = childrenByParentId.get(currentCategory.parentId) ?? [];
      children.push(currentCategory);
      childrenByParentId.set(currentCategory.parentId, children);
    }

    return this.buildCategoryTree(category, childrenByParentId, new Set());
  }

  private buildCategoryTree(
    category: Category,
    childrenByParentId: Map<number, Category[]>,
    visitedCategoryIds: Set<number>,
  ): CategoryTreeNode {
    if (visitedCategoryIds.has(category.id)) {
      throw new BadRequestException(
        `Category cycle detected at #${category.id}`,
      );
    }

    const nextVisitedCategoryIds = new Set(visitedCategoryIds);
    nextVisitedCategoryIds.add(category.id);

    return {
      id: category.id,
      name: category.name,
      children: (childrenByParentId.get(category.id) ?? []).map((child) =>
        this.buildCategoryTree(
          child,
          childrenByParentId,
          nextVisitedCategoryIds,
        ),
      ),
    };
  }

  async processProductBatch(
    productIds: number[],
  ): Promise<{ success: boolean; processed: number }> {
    let processed = 0;

    for (const id of productIds) {
      const product = await this.findOne(id);
      product.updatedAt = new Date();
      await this.productsRepository.save(product);
      processed++;
    }

    return { success: true, processed };
  }
}
