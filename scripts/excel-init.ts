/** Prepares the four Excel workbooks (creates tables, adds missing columns, text formats) and prints what it found. */
import { productionApp } from "../server/app.js";

const app = productionApp();
console.log(JSON.stringify(await app.book.init(), null, 2));
console.log(JSON.stringify(await app.book.status(), null, 2));
process.exit(0);
