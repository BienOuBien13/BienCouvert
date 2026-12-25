// Point d'entrée serverless Vercel pour l'API AssurClair.
// Exporte l'app Express (src/index.ts) — Vercel sert la fonction, sans listen().
// Ne pas ajouter ce fichier au tsconfig (Vercel compile api/*.ts lui-même).
// L'app est exportée par défaut par src/index.ts (P0 : export default app).
// Le body parsing est fait par Express (bodyParser 4 Mo, voir src/index.ts).
import app from '../src/index';

export default app;
