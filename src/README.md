# Source Architecture (`src/`)

> **Role:** Application source code root  
> **Framework:** React 18, TypeScript 5+, Tailwind CSS 3+, Vite 6+

---

## Subsystem Layout

| Directory | Scope & Responsibility | Purity / Side Effects |
| :--- | :--- | :--- |
| [`src/core/`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/core/README.md) | Pure business calculations (ledger math, date formatting in `Europe/London`, Surrey drive-time routing). | 🟢 100% Pure Functions (Zero I/O, zero database access). |
| [`src/db/`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/README.md) | Relational database schema (13 tables), LibSQL client initialization, seed routines, and query services. | 🟡 I/O (Database reads/writes). |
| [`src/server/`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/server/README.md) | Lightweight HTTP API request router embedded in Vite dev server via middleware. | 🟡 Network I/O, request routing. |
| [`src/integrations/`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/integrations/README.md) | External platform adapters: Google Calendar, Google Drive, Google Sheets, Monzo Bank API. | 🔴 External Cloud I/O. |
| [`src/components/`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/README.md) | User interface hierarchy organized by business domain screens and shared widgets. | 🟡 React UI State & Presentation. |

---

## State Flow Principles

```mermaid
flowchart TD
    UI[React Components / Screen Views]
    APIHandler[API Middleware Router (/api/*)]
    QueryLayer[Database Queries & Services]
    CoreEngine[Pure Domain Logic (core/)]
    DB[(LibSQL / SQLite myny.db)]

    UI -- "fetch('/api/...')" --> APIHandler
    APIHandler --> QueryLayer
    QueryLayer --> CoreEngine
    QueryLayer <--> DB
    APIHandler -- "JSON Response" --> UI
```
