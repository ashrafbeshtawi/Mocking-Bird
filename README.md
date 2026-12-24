# 🐦 Mockingbird

Mockingbird is a social media automation tool designed to effortlessly cross-post your content from Facebook to Twitter (X), ensuring your audience remains engaged across multiple platforms. Save time and streamline your social media strategy with automated sharing, detailed analytics, and robust security features.

## ✨ Features

- **Automated Cross-Posting**: Connect your Facebook pages and Twitter (X) accounts to automatically share your Facebook posts directly to Twitter.
- **Publish History & Analytics**: Keep track of all your cross-posts and gain insights into their performance with integrated analytics, helping you optimize your content strategy.
- **Secure & Private**: Your data and connections are protected with industry-standard security measures, giving you full control over your privacy settings.
- **Easy Setup**: A straightforward process to link your social media accounts and start automating.

## 🚀 How It Works

1.  **Sign Up & Connect**: Create an account and link your desired Facebook and Twitter (X) accounts.
2.  **Select Accounts**: Choose which specific Facebook pages and Twitter accounts you wish to connect for cross-posting.
3.  **Post on Facebook**: Once connected, simply post on Facebook, and Mockingbird will automatically share it to your linked Twitter (X) account.
4.  **Monitor & Analyze**: View your comprehensive publish history and analytics directly from your dashboard to track engagement and refine your strategy.

## 🛠️ Technologies Used

Mockingbird is built using a modern web stack, leveraging:

-   **Frontend**: Next.js 15, React 19, Material-UI (MUI)
-   **Backend**: Next.js API Routes
-   **Database**: PostgreSQL (`pg` driver)
-   **Authentication**: JSON Web Tokens (`jsonwebtoken`, `jose`), `bcrypt` for password hashing
-   **API Integrations**: `twitter-api-v2` (for Twitter/X), `facebook-js-sdk` (for Facebook)
-   **Environment Management**: `dotenv`
-   **Testing**: Jest, React Testing Library

## ⚙️ Setup and Installation

To get Mockingbird up and running locally, follow these steps:

### Prerequisites

-   Node.js (v18 or higher recommended)
-   npm (Node Package Manager)
-   PostgreSQL database
-   Twitter (X) Developer Account credentials
-   Facebook Developer Account credentials

### Steps

1.  **Clone the Repository**:
    ```bash
    git clone https://github.com/ashrafbeshtawi/Mocking-Bird.git
    cd Mocking-Bird
    ```

2.  **Install Dependencies**:
    ```bash
    npm install
    ```

3.  **Environment Configuration**:
    Copy the example environment file and update it with your actual credentials.
    ```bash
    cp .example.env .env
    ```
    Edit the `.env` file to include your PostgreSQL connection string, Twitter (X) API keys, Facebook App ID and Secret, and any other necessary environment variables.

4.  **Database Migration**:
    Run the database migrations to set up the required tables:
    ```bash
    npm run migrate
    ```

5.  **Run the Development Server**:
    For HTTP:
    ```bash
    npm run dev
    ```
    For HTTPS (requires `dev/server.js` setup, ensure certificates are configured in `cert/`):
    ```bash
    npm run dev:https
    ```

    The application will be accessible at `http://localhost:3000` or `https://localhost:3000` respectively.

### Local development with Docker

One container for the app (hot reload) and one for PostgreSQL. The app reads your `.env` like `npm run dev` does; only `DATABASE_STRING` is overridden to point at the `db` container.

```bash
docker compose up          # app on http://localhost:3000, Postgres on localhost:5433
docker compose down        # stop; add -v to also drop the database
```

On the first start the app container installs dependencies into its own volume and runs the migrations, so it takes a minute before the dev server is up. For host-side tools set `DATABASE_STRING=postgresql://postgres:dev@localhost:5433/mockingbird` in `.env`.

## 🐳 Docker

Every push to `main` builds a multi-arch image (amd64 + arm64) and publishes it to GitHub Container Registry as `ghcr.io/ashrafbeshtawi/mocking-bird:latest` (plus a `sha-<commit>` tag) via `.github/workflows/ci.yml`. The publish jobs only run after the unit and functional test jobs pass.

The container runs pending SQL migrations from `migrations/` on startup (tracked in `schema_migrations`), then starts the Next.js server on port 3000. All configuration is passed as environment variables at runtime — see `.example.env` for the full list; nothing is baked in at build time. The server checks the required settings when it starts (`src/lib/env.ts`) and exits with a list of everything missing or malformed.

```bash
docker build -t mockingbird .
docker run --rm -p 3000:3000 --env-file .env mockingbird
```

### Media storage

Uploaded images and videos are stored by the app itself in an S3 bucket (Garage, self-hosted), not by an external service. Nobody reaches the bucket directly: uploads and downloads go through the app.

```
 browser ──POST /api/media/upload──▶ app ──S3 (internal network)──▶ Garage bucket
 platforms ◀──GET /media/<id>.<ext>── app ◀─────────────────────────┘
```

- The browser streams each file to `POST /api/media/upload` (signed in; type, content and size checked on the server, `MEDIA_MAX_IMAGE_MB` / `MEDIA_MAX_VIDEO_MB`). Each user may have at most `MEDIA_MAX_USER_MB` (default 2048) stored at once, MCP downloads included, and uploads still in progress count with what they may still write (their declared size, else their per-file limit); an upload that would go over it gets 413, so one account cannot fill the host disk. The file is checked in a temporary file first and only then stored in the bucket (`S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`) under a random 22-character id.
- `GET /media/<id>.<ext>` serves it from the bucket without a session, with HTTP Range support, so the platforms can fetch it from `NEXTAUTH_URL`. Facebook, Instagram and Telegram fetch the files from there themselves. TikTok pulls videos and photo posts from there too (`PULL_FROM_URL`); the URL prefix `<NEXTAUTH_URL>/media/` must be verified in the TikTok developer portal.
- X, LinkedIn and YouTube read the file from the bucket instead of downloading it from the public URL. X needs the bytes: each file is streamed to a temporary file and uploaded from there in chunks, so no whole file is held in memory. MCP drafts with media URLs are downloaded into the same store.
- The bucket deletes every file after `MEDIA_RETENTION_DAYS` (default 7; its lifecycle rule in the deployment must use the same number), whether a draft still uses it or not. Records older than that do not count toward the quota, and every 6 hours the app deletes them. Deleting an account deletes the user's files.
- The quota reservations live in memory, so run one app instance. The bucket is not backed up: files are short-lived by design.

## 🧪 Tests

```bash
npm test                 # unit tests (Jest)
docker compose -f tests/functional/compose.yaml up -d --build --wait
npm run test:functional  # functional tests against the production image + a fresh Postgres
docker compose -f tests/functional/compose.yaml down -v
```

## 🤖 MCP Server

Mockingbird exposes an MCP (Model Context Protocol) endpoint at `/api/mcp` so AI clients like Claude can manage your drafts. Available tools:

- `list_connected_accounts` — the connected accounts the token may use, each with platform, id and name
- `list_drafts` / `search_drafts` / `add_draft` / `edit_draft` / `delete_draft` — manage post drafts (text, target accounts, optional media URLs); listing and search are paginated (`limit`/`offset`, response includes `total`) and take `last_days` to return only drafts updated in the last N days
- `create_media_upload` / `list_media` — upload a file from the client's machine for drafts. `create_media_upload` returns a one-time link (valid 15 minutes) to POST the raw file to, for example with `curl --data-binary @photo.jpg -H "Content-Type: image/jpeg" <link>`; the answer's `publicUrl` goes into a draft's `media`. `list_media` lists the files still stored, with when each expires
- `get_publish_history` — what was posted where and whether it succeeded, newest first; paginated like the draft listing, `last_days` limits it to the last N days (report texts omitted for efficiency)

Create a long-lived bearer token per client on the **MCP Access** page (shown once; each can be edited or revoked anytime). A token only uses the accounts it is given access to: **All accounts**, **All Facebook** (or any other platform, including accounts connected there later), or single accounts, in any mix. Accounts outside a token's access are hidden from it and cannot be draft targets. Then connect a client:

```bash
claude mcp add --transport http mockingbird https://your-host/api/mcp \
  --header "Authorization: Bearer <your-token>"
```

## 🤝 Contributing

We welcome contributions! If you're interested in improving Mockingbird, please feel free to fork the repository, make your changes, and submit a pull request.

## 📄 License

This project is licensed under the MIT License. See the `LICENSE` file for more details. (Note: A `LICENSE` file is not currently present, this is a placeholder.)
