import { deriveAll } from '../../src/model/notify-model.js';

// The open alerts of a state, without the read marks and the episodes around them.
export const deriveAlerts = (state, now, seen = {}, watch = {}) => deriveAll(state, now, seen, watch).open;
