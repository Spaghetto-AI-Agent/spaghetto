import Redis from 'ioredis';

export interface MemoryItem {
  timestamp: string;
  type: 'observation' | 'thought' | 'action' | 'result' | 'reflection' | 'user_feedback';
  content: string;
  metadata?: Record<string, unknown>;
}

export class ShortTermMemory {
  private items: MemoryItem[] = [];
  private maxItems: number;

  constructor(maxItems: number = 50) {
    this.maxItems = maxItems;
  }

  add(item: Omit<MemoryItem, 'timestamp'>): void {
    const memoryItem: MemoryItem = {
      ...item,
      timestamp: new Date().toISOString(),
    };

    this.items.push(memoryItem);

    if (this.items.length > this.maxItems) {
      this.items = this.items.slice(-this.maxItems);
    }
  }

  getRecent(count?: number): MemoryItem[] {
    if (count) {
      return this.items.slice(-count);
    }
    return [...this.items];
  }

  toContextString(): string {
    return this.items.map((m) => `[${m.type.toUpperCase()}] ${m.content}`).join('\n');
  }

  clear(): void {
    this.items = [];
  }
}

export class LongTermMemory {
  private redis: Redis;
  private maxItemsInContext: number;

  constructor(redis: Redis, maxItemsInContext: number = 20) {
    this.redis = redis;
    this.maxItemsInContext = maxItemsInContext;
  }

  private key(repoKey: string): string {
    return `ltm:${repoKey}`;
  }

  async store(repoKey: string, item: Omit<MemoryItem, 'timestamp'>): Promise<void> {
    const memoryItem: MemoryItem = {
      ...item,
      timestamp: new Date().toISOString(),
    };

    await this.redis.rpush(this.key(repoKey), JSON.stringify(memoryItem));
  }

  async recall(repoKey: string, count?: number): Promise<MemoryItem[]> {
    const limit = count ?? this.maxItemsInContext;
    const raw = await this.redis.lrange(this.key(repoKey), -limit, -1);

    return raw.map((r) => JSON.parse(r) as MemoryItem);
  }

  async count(repoKey: string): Promise<number> {
    return this.redis.llen(this.key(repoKey));
  }

  async toContextString(repoKey: string): Promise<string> {
    const items = await this.recall(repoKey, this.maxItemsInContext);

    if (items.length === 0) {
      return '';
    }

    return items.map((m) => `[${m.type.toUpperCase()}] ${m.content}`).join('\n');
  }

  async clearRepo(repoKey: string): Promise<void> {
    await this.redis.del(this.key(repoKey));
  }

  async disconnect(): Promise<void> {
    await this.redis.quit();
  }
}
