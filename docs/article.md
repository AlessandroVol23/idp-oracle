# Build an Intelligent Document Processor in One Data Store

Everybody wants to build AI applications.
But nobody knows a good use case.

One use case I have seen over and over again is processing incoming business documents.
In this article, I will show you how to build an Intelligent Document Processing (IDP) platform around the **procure-to-pay** cycle: it ingests **purchase orders, delivery notes, and invoices**, classifies them, and pulls out their structured fields — the procurement paperwork that lands in every finance inbox.

The twist: we do all of it inside **one** data store.

## The issue with datastores

IDP platforms are nothing new.
They are built and used in many companies already.
It is the typical internal tool where a bit of AI saves a lot of manual data entry.

Building one usually means stitching together several datastores:

- S3 for the document blobs
- DynamoDB for key/values
- Pinecone for the vectors
- A SQL database for aggregations

…sometimes even more.

In this article, I want to demonstrate how you can build all of that with just one datastore: **Oracle AI Database**.

## What is Oracle AI Database?

**Oracle AI Database** is Oracle's AI-native database — its flagship database with AI built **into the engine** rather than bolted on through external services.
Instead of wiring up separate OpenAI, Cohere, and vector-store APIs, the database can do the work for you.

Oracle doesn't just give you a `VECTOR` data type (you could get that from a Postgres extension too). You also get text extraction, chunking, embeddings, vector search, and even calls out to generative-AI models — all driven from SQL and PL/SQL via the `DBMS_VECTOR_CHAIN` package.

Let's build with it.

## The architecture

We have a typical REST + SPA architecture.
The frontend and backend run on AWS. The database lives in the free tier of Oracle Cloud (OCI).

![](architecture.png)

- Frontend: React SPA (Vite) + TanStack Router
- Backend: Hono API on AWS Lambda (Function URL)
- Hosting: S3 + CloudFront
- Database: Oracle AI Database (OCI Autonomous, Always Free tier)

AWS provides only compute and hosting. Everything *about* a document — the original file, the extracted text, the structured JSON, and the vector — lives in Oracle AI Database.

## The documents we process

The application detects and structures incoming documents. We picked the three documents of the **procure-to-pay** cycle:

- **Purchase order** — you order the goods
- **Delivery note** — the goods arrive (items and quantities, but no prices)
- **Invoice** — you get billed

For each type we generated a handful of sample PDFs and **embedded these labeled examples** into the database. When a new document arrives, the app **compares its embedding against those labeled examples** to decide which type it most resembles. There is no rules engine and no fine-tuning — just vectors and distance.

### Uploading documents

![](uploading-docs.png)

You upload a document, which kicks off the ingest process (explained in detail below).

### Viewing documents and content

![](docs-app.png)

In the app you can open any document to see the original PDF, the extracted fields (which differ per type), and similar documents found via vector search.

## A two-minute primer on vectors

A vector embedding is just a list of numbers that represents the *meaning* of a piece of text. You can picture each document as a point in space.

![](vectors.png)

Documents of the same type land near each other; different types land further apart.

To classify a new document, we embed it and measure the distance to the labeled examples we already stored. The closest examples win.

For example, when a new document comes in we check whether it sits closer to a purchase order, a delivery note, or an invoice:

- `distance(new, purchase-order-sample) = 0.1` ✅
- `distance(new, delivery-note-sample)  = 0.7` ❌
- `distance(new, invoice-sample)        = 0.4` ❌

The smallest distance is the most similar, so we classify the new document as a purchase order.

![](vector-distances.png)

## Prerequisites

To follow along you need:

- **Node 20+ and pnpm 10+**
- An **OCI Free account** with an **Oracle AI Database** (Autonomous, Always Free tier), with the wallet downloaded locally
- An **OCI API key** for OCI Generative AI (used by the extraction step)
- An **AWS account** (only if you want to deploy; you can run everything locally without it)

Two short provisioning guides in the repo walk you through the slow parts:

- [`docs/01-provision-oracle.md`](./01-provision-oracle.md) — create the database, download the wallet, run the migrations, load the embedding model.
- [`docs/02-provision-oci-genai.md`](./02-provision-oci-genai.md) — create the API key and register the in-database OCI Generative AI credential.

When the database is provisioned and `.env` is filled in (see `.env.example`), bootstrap everything with:

```bash
pnpm install
pnpm db:setup                 # creates the idp user, schema, indexes, duality views
pnpm db:setup-onnx            # loads the ONNX embedding model as "doc_embedder"
pnpm db:setup-oci-credential  # registers the OCI Generative AI credential + smoke-tests it
```

## Setting up the database

### The schema

The whole application lives in two tables. `documents` holds the file and everything we derive from it, including the 384-dimension embedding as a native `VECTOR` column:

```sql
CREATE TABLE documents (
  id                RAW(16)         DEFAULT SYS_GUID() PRIMARY KEY,
  doc_type          VARCHAR2(16)    DEFAULT 'unknown' NOT NULL,
  status            VARCHAR2(32)    DEFAULT 'pending' NOT NULL,
  original_filename VARCHAR2(512)   NOT NULL,
  mime_type         VARCHAR2(128)   NOT NULL,
  byte_size         NUMBER          NOT NULL,
  page_count        NUMBER,
  language          VARCHAR2(8),
  failed_reason     VARCHAR2(512),
  created_at        TIMESTAMP       DEFAULT SYSTIMESTAMP NOT NULL,
  updated_at        TIMESTAMP       DEFAULT SYSTIMESTAMP NOT NULL,
  file_blob         BLOB            NOT NULL,
  extracted_text    CLOB,
  embedding         VECTOR(384, FLOAT32),
  CONSTRAINT documents_doc_type_chk
    CHECK (doc_type IN ('invoice', 'purchase_order', 'delivery_note', 'unknown')),
  CONSTRAINT documents_status_chk
    CHECK (status IN ('pending','text_extracted','classified','fields_extracted','embedded','done','failed'))
);

CREATE TABLE document_fields (
  document_id RAW(16)   PRIMARY KEY,
  payload     JSON      NOT NULL,
  created_at  TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
  updated_at  TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT document_fields_document_fk
    FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
);
```

A vector index makes nearest-neighbor search hit a graph instead of a brute-force scan:

```sql
CREATE VECTOR INDEX documents_embedding_idx
  ON documents (embedding)
  ORGANIZATION INMEMORY NEIGHBOR GRAPH
  DISTANCE COSINE
  WITH TARGET ACCURACY 95;
```

The per-type structured fields are read and written through **JSON Relational Duality Views** (one per document type), so the API can treat each document as a single JSON object while the rows underneath stay relational. Full DDL is in [`packages/db/migrations`](../packages/db/migrations).

### Loading the embedding model

Oracle AI Database generates embeddings *inside* the database from an ONNX model you upload once. We use Oracle's pre-built `all_MiniLM_L12_v2.onnx` (384-dim output), loaded with `DBMS_VECTOR.LOAD_ONNX_MODEL` and registered under the name `doc_embedder`. `pnpm db:setup-onnx` does the download and load and prints:

```
Phase 1: ADMIN pulls all_MiniLM_L12_v2.onnx into DATA_PUMP_DIR
  ✓ all_MiniLM_L12_v2.onnx = 133322334 bytes

Phase 2: idp loads "doc_embedder" from DATA_PUMP_DIR
  ✓ model doc_embedder loaded
  ✓ embedding dimension = 384
```

### Registering the OCI Generative AI credential

The extraction step (the only LLM call in the pipeline) runs *from* the database via `DBMS_VECTOR_CHAIN.UTL_TO_GENERATE_TEXT`, which calls OCI Generative AI. For that, the database needs a credential built from your OCI API key:

```sql
BEGIN
  DBMS_VECTOR_CHAIN.CREATE_CREDENTIAL(
    credential_name => 'OCI_CRED',
    params => JSON('{
      "user_ocid":        "ocid1.user.oc1..xxxx",
      "tenancy_ocid":     "ocid1.tenancy.oc1..xxxx",
      "compartment_ocid": "ocid1.compartment.oc1..xxxx",
      "private_key":      "<PEM body, without the BEGIN/END lines>",
      "fingerprint":      "aa:bb:cc:..."
    }')
  );
END;
/
```

You also need the IAM policy `allow group <your-group> to manage generative-ai-family in tenancy`. `pnpm db:setup-oci-credential` grants the database privileges, opens the outbound network ACL to the OCI Generative AI host, registers `OCI_CRED`, and runs a smoke test:

```
Phase 3: smoke test UTL_TO_GENERATE_TEXT against meta.llama-3.3-70b-instruct in eu-frankfurt-1
  ✓ response: PONG.
```

If you see `PONG`, the whole chain (API key → fingerprint → network → credential → model) works.

## Ingesting documents

The core of the application is the ingest pipeline.

![](ingest-process.png)

When a document arrives, the pipeline:

1. Stores the uploaded file as a `BLOB` row with status `pending`.
2. Calls `DBMS_VECTOR_CHAIN.UTL_TO_TEXT` to extract the text and saves it.
3. Calls `DBMS_VECTOR_CHAIN.UTL_TO_SUMMARY` to generate a short extractive summary.
4. Generates a 384-dim embedding with `VECTOR_EMBEDDING` using the loaded ONNX model.
5. Classifies the document by running a k-NN vector search against the labeled examples — **no LLM call**.
6. Extracts the typed fields with `DBMS_VECTOR_CHAIN.UTL_TO_GENERATE_TEXT`.

It sounds straightforward, and it is — but it's worth pausing on the fact that **one database** stores the file, extracts its text, summarizes it, computes the embedding, runs the vector search, and makes the LLM call. Let's look at each step.

### Step 1 — Text extraction with `UTL_TO_TEXT`

`DBMS_VECTOR_CHAIN.UTL_TO_TEXT` reads a `BLOB` (or `CLOB`) and returns the document's text as a `CLOB`. It uses the Oracle Text engine and handles many formats — the docs name PDF, DOC, JSON, XML, and HTML, and Oracle Text supports around 150 file types in total.

```sql
UPDATE documents
SET extracted_text = DBMS_VECTOR_CHAIN.UTL_TO_TEXT(file_blob)
WHERE id = HEXTORAW(:id);
```

**Important caveat:** `UTL_TO_TEXT` extracts *embedded* text. It does **not** perform OCR. Oracle is explicit that "a scanned document is usually an image and AUTO_FILTER does not perform optical character recognition." So a scanned or image-only PDF will come back empty. For those, you need a separate OCR step or a vision-capable model to turn the pixels into text *before* this step. Our sample documents are digitally generated PDFs, so plain `UTL_TO_TEXT` is enough.

### Step 2 — Summaries with `UTL_TO_SUMMARY`

Oracle AI Database can summarize a document with `UTL_TO_SUMMARY` and the in-database (`"database"`) provider, which uses Oracle Text — no external call, nothing to pay per request. This produces an **extractive** summary: the most representative sentences pulled straight from the document.

```sql
SELECT DBMS_VECTOR_CHAIN.UTL_TO_SUMMARY(
  extracted_text,
  JSON('{"provider":"database","glevel":"sentence","numParagraphs":3}')
) FROM documents WHERE id = HEXTORAW(:id);
```

Two things to get right here:

- The length parameter for the database provider is **`numParagraphs`**, not `numSentences` — even when `glevel` is `sentence`. There is no `numSentences` parameter; `numParagraphs` doubles as the sentence count when `glevel` is `sentence`.
- If you want an **abstractive** summary (one the model rewrites in its own words), don't reach for `UTL_TO_SUMMARY`'s OCI Generative AI provider — at the time of writing, the Generative AI summarization model and endpoint it relied on have been retired, so the current Oracle docs note that path does not work. Generate an abstractive summary separately with `UTL_TO_GENERATE_TEXT` and a "summarize this" prompt instead:

```sql
SELECT DBMS_VECTOR_CHAIN.UTL_TO_GENERATE_TEXT(
  'Summarize the following document in three sentences:' || CHR(10) || :text,
  JSON('{
    "provider":        "ocigenai",
    "credential_name": "OCI_CRED",
    "url":             "https://inference.generativeai.eu-frankfurt-1.oci.oraclecloud.com/20231130/actions/chat",
    "model":           "meta.llama-3.3-70b-instruct",
    "chatRequest":     { "maxTokens": 256 }
  }')
) FROM dual;
```

The demo uses the cheap extractive summary in the UI; the abstractive call above is there if you want a more readable one.

### Step 3 — Embeddings with `VECTOR_EMBEDDING`

Before we can classify by vectors, we need a vector. Oracle AI Database generates one inside the database from the ONNX model we loaded earlier:

```sql
UPDATE documents
SET embedding = VECTOR_EMBEDDING(doc_embedder USING extracted_text AS data)
WHERE id = HEXTORAW(:id);
```

No external embedding service, no second store. The 384-dim vector ends up in the same row as the BLOB and the extracted text.

**One important note on size.** `VECTOR_EMBEDDING` here embeds the *entire* extracted text in a single call. That is fine **only because our documents are short, single-page files** that fit inside the model's input window (`all_MiniLM_L12_v2` truncates input past ~256 word pieces). If you feed it a long multi-page report, the tail of the document is silently dropped and the embedding gets blurry.

For larger documents, chunk first and embed each chunk. Oracle AI Database has a purpose-built chain for exactly this — `UTL_TO_TEXT` extracts the text, `UTL_TO_CHUNKS` splits it into bounded passages, and `UTL_TO_EMBEDDINGS` turns each chunk into its own vector:

![Chunking flow: UTL_TO_TEXT extracts plain text, UTL_TO_CHUNKS splits it into chunks, UTL_TO_EMBEDDINGS turns each chunk into a 384-dim vector](chunking-flow.png)

In one SQL statement the whole chain looks like this:

```sql
-- TEXT -> CHUNKS -> EMBEDDINGS, in one statement
SELECT et.*
FROM documents d,
     DBMS_VECTOR_CHAIN.UTL_TO_EMBEDDINGS(
       DBMS_VECTOR_CHAIN.UTL_TO_CHUNKS(
         DBMS_VECTOR_CHAIN.UTL_TO_TEXT(d.file_blob),
         JSON('{ "by":"words", "max":"200", "overlap":"20", "split":"recursively" }')
       ),
       JSON('{ "provider":"database", "model":"doc_embedder" }')
     ) et
WHERE d.id = HEXTORAW(:id);
```

You'd then store one embedding row per chunk and search across them. `UTL_TO_EMBEDDINGS` even caps input at 4000 characters per element to nudge you toward chunking. We keep the single-call version for the demo because the documents are bounded; reach for the chunking chain the moment they aren't.

### Step 4 — Classifying with k-NN (no LLM)

There are two ways to classify a document:

1. Ask an LLM "what kind of document is this?"
2. Ask your vectors which labeled examples it resembles.

You could do both. To show what the database alone can do, we go with **pure vectors**.

We run a k-nearest-neighbors search: find the labeled examples closest to the new document's embedding and take the majority type.

```sql
SELECT b.doc_type
FROM documents a, documents b
WHERE a.id = :new
  AND b.id != :new
  AND b.doc_type IN ('invoice', 'purchase_order', 'delivery_note')
  AND b.status = 'done'
ORDER BY VECTOR_DISTANCE(a.embedding, b.embedding, COSINE)
FETCH FIRST 5 ROWS ONLY;
```

This is the only classification step. No LLM is involved. The same vector that powers the "similar documents" panel in the UI also assigns the document type — it simply **compares document embeddings**.

How well does pure-vector classification do here? On the seeded corpus, a leave-one-out k-NN test lands around **90%**: delivery notes are easy (they have no prices or totals, so their embeddings sit far from the money documents), while the occasional miss is an invoice classified as a purchase order — the two are structurally similar (both are line items, taxes, and a total). That's the honest trade-off of classifying with a general-purpose embedding model and no LLM. If you needed to close that gap, the natural move is a hybrid of the two approaches above: fall back to an LLM classification call (another `UTL_TO_GENERATE_TEXT`) only when the nearest-neighbor vote is low-confidence.

### Step 5 — Extracting fields with `UTL_TO_GENERATE_TEXT`

Vectors tell us **what** a document is. They can't tell us **what's in it**.

For that we need structured output: vendor and invoice number for an invoice, PO number and supplier and expected delivery date for a purchase order, delivery-note number and carrier and the delivered items for a delivery note. Different fields per type, returned as typed JSON.

This is the one place where we still call an LLM, and the database makes the call for us via `DBMS_VECTOR_CHAIN.UTL_TO_GENERATE_TEXT`, routed to OCI Generative AI:

```sql
SELECT DBMS_VECTOR_CHAIN.UTL_TO_GENERATE_TEXT(
  :prompt,
  JSON('{
    "provider":        "ocigenai",
    "credential_name": "OCI_CRED",
    "url":             "https://inference.generativeai.eu-frankfurt-1.oci.oraclecloud.com/20231130/actions/chat",
    "model":           "meta.llama-3.3-70b-instruct",
    "chatRequest":     { "maxTokens": 4096, "temperature": 0 }
  }')
) AS out FROM dual;
```

A few things worth calling out:

- The model defaults to **`meta.llama-3.3-70b-instruct`** — the model Oracle's own docs use in their example, and one that's broadly available. Swapping it is a one-line `.env` change (`OCI_GENAI_MODEL`). Cohere's `cohere.command-a-03-2025` is a strong alternative. Avoid `cohere.command-r-plus-08-2024` / `cohere.command-r-08-2024`: those are deprecated and scheduled to retire on **2026-07-10**.
- The `url` is the OCI Generative AI **Chat** endpoint, derived from your region: `https://inference.generativeai.<region>.oci.oraclecloud.com/20231130/actions/chat`.
- This call needs the `OCI_CRED` credential and IAM policy from the setup step above — it won't work without them.

The prompt includes the extracted text and a JSON Schema generated from our Zod schema for the document type. We get back a CLOB with the model's JSON answer, which we validate against the same Zod schema in TypeScript. If validation fails, we retry once with the Zod error fed back into the prompt so the model can self-correct. The typed object then goes into `document_fields.payload`.

So, per document:

- One LLM call (field extraction)
- Zero LLM calls for classification
- Zero LLM calls for embeddings
- Zero LLM calls for text extraction

## Validate it end to end

With the database set up, run the API and seed it with the committed sample PDFs:

```bash
pnpm dev:api   # Hono on :8787
pnpm seed      # uploads every sample PDF and waits for ingest
```

`pnpm seed` prints a per-file result and a summary you can sanity-check:

```
  ✓ invoice-01.pdf         type=invoice         status=done  3.1s
  ✓ purchase-order-01.pdf  type=purchase_order  status=done  2.8s
  ✓ delivery-note-01.pdf   type=delivery_note   status=done  2.6s
  ...
Summary
  by type:   {"invoice":10,"purchase_order":10,"delivery_note":10}
  by status: {"done":30}
```

If a document lands on `status=failed`, the reason is stored in `documents.failed_reason` (a common one is `no_text_extracted` for a scanned/image PDF — see the OCR caveat above). The two provisioning guides each end with a troubleshooting table covering the usual wallet, credential, and region errors.

## Deployment

You can deploy the whole thing into your own AWS account:

```bash
pnpm cdk:deploy
```

It's hosted on S3 + CloudFront, with the API in a single Lambda Function URL. At low scale it costs essentially nothing.

Have fun trying it out!
