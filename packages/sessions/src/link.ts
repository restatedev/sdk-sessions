// A private link from an object this package makes to a value (the attempt
// behind a `ctx.db`, the stop of a context): set once at creation and read
// only by this package. Not enumerable, so the object shows only its fields.

export class Link<T> {
  private readonly key: symbol;

  constructor(what: string) {
    this.key = Symbol(what);
  }

  /** Link `owner` to `value`, once, before it is frozen. */
  on<O extends object>(owner: O, value: T): O {
    return Object.defineProperty(owner, this.key, { value });
  }

  /** What `owner` is linked to, if it has this link. */
  of(owner: object): T | undefined {
    return (owner as Record<symbol, T | undefined>)[this.key];
  }
}
