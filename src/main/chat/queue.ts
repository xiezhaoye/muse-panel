// 同一账号串行执行、不同账号可并行的小队列。前一任务失败也要释放。
export class AccountQueue {
  private tails = new Map<string, Promise<void>>()

  run<T>(id: string, job: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(id) ?? Promise.resolve()).then(job)
    const tail = result.then(() => {}, () => {})
    this.tails.set(id, tail)
    void tail.then(() => {
      if (this.tails.get(id) === tail) this.tails.delete(id)
    })
    return result
  }
}
