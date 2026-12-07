# Architecture

The web stack profile of the factory (decision 0001 of this brain).

- Next.js with the App Router and TypeScript in strict mode.
- `src/app/`: routes and pages. Server components by default; client components only where a page needs state in the browser.
- `src/components/`: reusable UI pieces, styled with Tailwind.
- `src/data/`: the only module that reads or writes data. It exports one interface with an in-memory implementation for tests and, once the product needs one, a Postgres implementation.
- `src/lib/`: pure helpers with no access to data or the network.
- Tests sit next to the code they test and run with `npm test`, with no database and no network.
- Hosting is not decided yet.
