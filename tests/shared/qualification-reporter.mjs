import { appendFileSync } from 'node:fs';
import { tap } from 'node:test/reporters';

export default async function* report(events) {
  async function* record() {
    for await (const event of events) {
      if (['test:enqueue', 'test:dequeue', 'test:complete', 'test:summary'].includes(event.type)) {
        const { details, ...data } = event.data;
        if (details) {
          const { duration_ms, type, passed, error } = details;
          data.details = { duration_ms, type, passed };
          if (error) {
            const { name, message, code, failureType } = error;
            data.details.error = { name, message, code, failureType };
          }
        }
        appendFileSync(process.env.PONDEROSA_TEST_EVENTS, JSON.stringify({ type: event.type, data }) + '\n');
      }
      yield event;
    }
  }
  yield* tap(record());
}
