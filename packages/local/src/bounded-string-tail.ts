/**
 * Retains the trailing `maxChars` UTF-16 code units appended across arbitrary
 * chunks without repeatedly flattening and copying a rolling string on each append.
 */
export class BoundedStringTail {
  private chunks: string[] = [];
  private head = 0;
  private totalChars = 0;

  constructor(private readonly maxChars: number) {}

  append(chunk: string): void {
    if (!chunk || this.maxChars <= 0) return;
    if (chunk.length >= this.maxChars) {
      this.chunks = [chunk.slice(-this.maxChars)];
      this.head = 0;
      this.totalChars = this.maxChars;
      return;
    }
    this.chunks.push(chunk);
    this.totalChars += chunk.length;
    while (
      this.head < this.chunks.length &&
      this.totalChars - this.chunks[this.head].length >= this.maxChars
    ) {
      this.totalChars -= this.chunks[this.head].length;
      this.chunks[this.head] = "";
      this.head++;
    }
    if (this.head >= 64 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  toString(): string {
    if (this.totalChars === 0 || this.maxChars <= 0) return "";
    const active = this.head > 0 ? this.chunks.slice(this.head) : this.chunks;
    const joined = active.length === 1 ? active[0] : active.join("");
    return joined.length > this.maxChars
      ? joined.slice(-this.maxChars)
      : joined;
  }
}
