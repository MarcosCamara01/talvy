import { createServer } from "node:http";
import { TARGETS } from "./seed.mjs";

/** The booking system of the carriers, which belongs to somebody else. It answers like a real one, or not at all. */
export async function startCarrierService() {
  const bookings = [];
  const server = createServer((req, res) => {
    void (async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { reference } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const key = String(req.headers["idempotency-key"]);
      const known = bookings.find((booking) => booking.key === key);
      const booking = known ?? { key, reference, bookingNumber: `BK-${730_000 + Number(reference.slice(-3))}` };
      if (known === undefined) bookings.push(booking);
      if (reference === TARGETS.tenderUnanswered) {
        // It took the booking, and the connection breaks before the answer.
        req.socket.destroy();
        return;
      }
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ bookingNumber: booking.bookingNumber }));
    })().catch(() => {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "Bad request" }));
    });
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    listBookings: () => bookings.map(({ reference, bookingNumber }) => ({ reference, bookingNumber })),
    forgetBookings: () => bookings.splice(0),
    close: () => new Promise((done) => server.close(done)),
  };
}
