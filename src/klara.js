// Deliberately not connected. This module must not perform financial writes
// until a separate, verified KLARA integration is commissioned.
import {AppError} from './model.js';
export async function sendDayToKlara(){throw new AppError(409,'Klara-Buchung deaktiviert. Nur Vorbereitung und Abgleich möglich.');}
