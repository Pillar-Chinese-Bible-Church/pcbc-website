import { weeklySermons } from "../../../lib/sermon-archive.js";
export const onRequest = context => weeklySermons(context);
