/**
 * shared/queue.js —— 通用异步 FIFO 队列（生产者-消费者解耦用）
 *
 * 暴露 window.SHARED_ASYNC_QUEUE = { makeAsyncQueue }
 *
 * 用法：
 *   const q = makeAsyncQueue();
 *   // 生产者：
 *   q.push(item1); q.push(item2); ... q.done(); // 不再生产了
 *   // 消费者：
 *   while (true) {
 *     const { value, done } = await q.take();
 *     if (done) break;
 *     process(value);
 *   }
 *
 * 线程安全（单主线程环境下）：
 *   - push 可以在任意时机同步调用（包括消费者正在 await take）；
 *   - take 在队列为空时返回一个挂起的 Promise，有 push 即 resolve；
 *   - done 标记后，所有等待 take 的消费者都会收到 { done: true }；
 *   - shutdown() 清空队列并标记关闭，用于异常中止；
 *   - 支持多个生产者 + 多个消费者（本项目里每个场景都只单生产者+单消费者）。
 */
(function () {
  'use strict';
  if (window.SHARED_ASYNC_QUEUE) return; // 幂等

  function makeAsyncQueue() {
    const queue = [];            // 待消费的元素
    const waiters = [];          // 等待中消费者的 { resolve, reject }
    let closed = false;          // 是否已 shutdown/done
    let ended = false;           // 是否已 done（生产者不再生产）

    // 唤醒一个等待的消费者
    function _wake() {
      if (waiters.length === 0) return;
      if (queue.length === 0 && !closed && !ended) return;
      const w = waiters.shift();
      if (closed) {
        w.resolve({ value: undefined, done: true, error: 'shutdown' });
        return;
      }
      if (queue.length > 0) {
        w.resolve({ value: queue.shift(), done: false });
        return;
      }
      if (ended) {
        w.resolve({ value: undefined, done: true });
      }
    }

    function push(item) {
      if (closed) return false;
      queue.push(item);
      _wake();
      return true;
    }

    function take() {
      if (closed) return Promise.resolve({ value: undefined, done: true, error: 'shutdown' });
      if (queue.length > 0) {
        return Promise.resolve({ value: queue.shift(), done: false });
      }
      if (ended) {
        return Promise.resolve({ value: undefined, done: true });
      }
      return new Promise((resolve) => {
        waiters.push({ resolve });
      });
    }

    // 生产者声明不再 push（自然结束）
    function done() {
      ended = true;
      // 唤醒所有等待的消费者
      while (waiters.length > 0) _wake();
    }

    // 异常中止：清空队列 + 唤醒全部消费者并返回 done
    function shutdown() {
      closed = true;
      queue.length = 0;
      while (waiters.length > 0) _wake();
    }

    function size() { return queue.length; }
    function isClosed() { return closed; }
    function isEnded() { return ended && queue.length === 0; }

    return { push, take, done, shutdown, size, isClosed, isEnded };
  }

  window.SHARED_ASYNC_QUEUE = { makeAsyncQueue };
})();
