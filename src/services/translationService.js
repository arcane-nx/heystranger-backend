/**
 * On-demand neural message translation helper.
 * Supports Google Translate (default), DeepL, LibreTranslate, and MyMemory APIs.
 * Never persists message text.
 */
class TranslationService {
  /**
   * @param {{
   *   apiUrl: string,
   *   apiKey?: string,
   *   timeoutMs?: number,
   *   fetchImpl?: typeof fetch
   * }} options
   */
  constructor({ apiUrl, apiKey = '', timeoutMs = 5000, fetchImpl } = {}) {
    this.apiUrl = (apiUrl || '').trim();
    this.apiKey = (apiKey || '').trim();
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl || globalThis.fetch;
  }

  isConfigured() {
    return Boolean(this.apiUrl && typeof this.fetchImpl === 'function');
  }

  /**
   * Translate a message text into targetLang.
   *
   * @param {{ text: string, targetLang: string, sourceLang?: string }} params
   * @returns {Promise<{ ok: boolean, translatedText?: string, targetLang?: string, detectedLang?: string|null, error?: string }>}
   */
  async translate({ text, targetLang, sourceLang = 'auto' }) {
    if (!this.isConfigured()) {
      return { ok: false, error: 'Translation service is not configured.' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const normalizedSource =
        sourceLang && sourceLang !== 'any' ? sourceLang : 'auto';

      // 1. Google Translate neural endpoint (default — 240+ languages with strong auto-detect)
      if (this.apiUrl.includes('translate.googleapis.com')) {
        const url = new URL(this.apiUrl);
        url.searchParams.set('client', 'gtx');
        url.searchParams.set('sl', normalizedSource);
        url.searchParams.set('tl', targetLang);
        url.searchParams.set('dt', 't');
        url.searchParams.set('q', text);

        const res = await this.fetchImpl(url.toString(), {
          method: 'GET',
          headers: {
            'User-Agent': 'HeyStranger/1.0',
          },
          signal: controller.signal,
        });
        if (!res.ok) {
          return { ok: false, error: 'Translation provider unavailable.' };
        }
        const data = await res.json();
        const segments = Array.isArray(data) && Array.isArray(data[0]) ? data[0] : null;
        if (!segments) {
          return { ok: false, error: 'Unable to translate message.' };
        }
        const translatedText = segments
          .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
          .join('')
          .trim();

        if (!translatedText) {
          return { ok: false, error: 'Unable to translate message.' };
        }
        const detectedLang = typeof data[2] === 'string' ? data[2] : null;
        return { ok: true, translatedText, targetLang, detectedLang };
      }

      // 2. DeepL API (when configured with DEEPL URL + API key)
      if (this.apiUrl.includes('deepl.com')) {
        const form = new URLSearchParams();
        form.set('text', text);
        form.set('target_lang', targetLang.toUpperCase());
        if (normalizedSource !== 'auto') {
          form.set('source_lang', normalizedSource.toUpperCase());
        }

        const res = await this.fetchImpl(this.apiUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            ...(this.apiKey ? { Authorization: `DeepL-Auth-Key ${this.apiKey}` } : {}),
          },
          body: form.toString(),
          signal: controller.signal,
        });
        if (!res.ok) {
          return { ok: false, error: 'Translation provider unavailable.' };
        }
        const data = await res.json();
        const first = data && Array.isArray(data.translations) ? data.translations[0] : null;
        if (!first || typeof first.text !== 'string' || !first.text.trim()) {
          return { ok: false, error: 'Unable to translate message.' };
        }
        return {
          ok: true,
          translatedText: first.text.trim(),
          targetLang,
          detectedLang: first.detected_source_language
            ? String(first.detected_source_language).toLowerCase()
            : null,
        };
      }

      // 3. MyMemory API (optional fallback if explicitly configured)
      if (this.apiUrl.includes('mymemory.translated.net')) {
        const src = normalizedSource === 'auto' ? 'autodetect' : normalizedSource;
        const url = new URL(this.apiUrl);
        url.searchParams.set('q', text);
        url.searchParams.set('langpair', `${src}|${targetLang}`);
        if (this.apiKey) {
          url.searchParams.set('key', this.apiKey);
        }

        const res = await this.fetchImpl(url.toString(), {
          method: 'GET',
          signal: controller.signal,
        });
        if (!res.ok) {
          return { ok: false, error: 'Translation provider unavailable.' };
        }
        const data = await res.json();
        const translatedText = data && data.responseData && data.responseData.translatedText;
        if (typeof translatedText !== 'string' || !translatedText.trim()) {
          return { ok: false, error: 'Unable to translate message.' };
        }
        return { ok: true, translatedText: translatedText.trim(), targetLang, detectedLang: null };
      }

      // 4. LibreTranslate-compatible JSON POST endpoint
      const res = await this.fetchImpl(this.apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          q: text,
          source: normalizedSource,
          target: targetLang,
          format: 'text',
          ...(this.apiKey ? { api_key: this.apiKey } : {}),
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        return { ok: false, error: 'Translation provider unavailable.' };
      }
      const data = await res.json();
      const translatedText = data && (data.translatedText || data.translation);
      if (typeof translatedText !== 'string' || !translatedText.trim()) {
        return { ok: false, error: 'Unable to translate message.' };
      }
      return {
        ok: true,
        translatedText: translatedText.trim(),
        targetLang,
        detectedLang:
          data.detectedLanguage && typeof data.detectedLanguage.language === 'string'
            ? data.detectedLanguage.language
            : null,
      };
    } catch (_err) {
      return { ok: false, error: 'Translation request timed out or failed.' };
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = { TranslationService };
