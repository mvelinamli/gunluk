import { describe, expect, it } from 'vitest';
import { validatePlainTextInput } from '../src/utils/textOnly';

const REASONS = {
  dataUri: 'Yalnızca düz metin girişine izin verilir; gömülü medya veya dosya eklenemez.',
  htmlEmbed: 'Yalnızca düz metin girişine izin verilir; HTML bağlantısı veya medya etiketi eklenemez.',
  markdown: 'Yalnızca düz metin girişine izin verilir; bağlantı veya görsel sözdizimi eklenemez.',
  url: 'Yalnızca düz metin girişine izin verilir; web bağlantısı (URL) eklenemez.',
};

describe('textOnly utils', () => {
  describe('validatePlainTextInput', () => {
    describe('valid plain text inputs', () => {
      it('accepts standard plain text and multi-line notes', () => {
        expect(validatePlainTextInput('Bugün sabah yürüyüş yaptım.')).toEqual({ valid: true });
        expect(validatePlainTextInput('İlk satır\nİkinci satır\n\nÜçüncü paragraf.')).toEqual({ valid: true });
      });

      it('accepts empty and whitespace-only strings', () => {
        expect(validatePlainTextInput('')).toEqual({ valid: true });
        expect(validatePlainTextInput('   ')).toEqual({ valid: true });
        expect(validatePlainTextInput('\t\n  \r\n')).toEqual({ valid: true });
      });

      it('accepts Turkish characters, emojis, and common punctuation', () => {
        expect(validatePlainTextInput('Çğıİöşü ÇĞIİÖŞÜ — İstanbulda güneşli bir öğlen!')).toEqual({
          valid: true,
        });
        expect(validatePlainTextInput('Harika bir gün 😊🚀🎉 #günlük @veli %100 & * (not) [liste]')).toEqual({
          valid: true,
        });
      });

      it('accepts lookalike text that does not match forbidden patterns', () => {
        expect(validatePlainTextInput('İletişim: veli@example.com')).toEqual({ valid: true });
        expect(validatePlainTextInput('Not: example.com veya www.localhost')).toEqual({ valid: true });
        expect(validatePlainTextInput('3 < 5 ve 10 > 2; <apple> ile <b>kalın</b>')).toEqual({ valid: true });
        expect(validatePlainTextInput('Köşeli [parantez] veya boş hedef [metin]() ve [metin](   )')).toEqual({
          valid: true,
        });
        expect(validatePlainTextInput('data:text/plain;base64,SGVsbG8=')).toEqual({ valid: true });
      });
    });

    describe('data URI rejection', () => {
      it('rejects base64 data URIs for image, video, audio, and application types', () => {
        const samples = [
          'data:image/png;base64,iVBORw0KGgo=',
          'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
          'data:video/mp4;base64,AAAA',
          'data:audio/mpeg;base64,SUQz',
          'data:application/vnd.ms-excel;base64,0M8R',
        ];

        for (const sample of samples) {
          expect(validatePlainTextInput(`Ek: ${sample}`)).toEqual({
            valid: false,
            reason: REASONS.dataUri,
          });
        }
      });

      it('rejects base64 data URIs for text/html regardless of case', () => {
        expect(validatePlainTextInput('data:text/html;base64,PGgxPg==')).toEqual({
          valid: false,
          reason: REASONS.dataUri,
        });
        expect(validatePlainTextInput('DATA:TEXT/HTML;BASE64,')).toEqual({
          valid: false,
          reason: REASONS.dataUri,
        });
      });

      it('matches data URIs case-insensitively', () => {
        expect(validatePlainTextInput('DATA:IMAGE/JPEG;BASE64,/9j/4AAQ')).toEqual({
          valid: false,
          reason: REASONS.dataUri,
        });
      });
    });

    describe('HTML embed rejection', () => {
      it('rejects forbidden HTML link, media, and script tags', () => {
        const tags = [
          '<a href="ornek">bağlantı</a>',
          '<img src="foto.png" alt="foto">',
          '<iframe src="embed"></iframe>',
          '<video controls></video>',
          '<audio src="ses.mp3"></audio>',
          '<source src="ses.ogg">',
          '<embed src="dosya.swf">',
          '<object data="dosya.pdf"></object>',
          '<svg width="10"></svg>',
          '<script>alert(1)</script>',
          '<link rel="stylesheet" href="stil.css">',
        ];

        for (const tag of tags) {
          expect(validatePlainTextInput(`Metin ${tag} devamı`)).toEqual({
            valid: false,
            reason: REASONS.htmlEmbed,
          });
        }
      });

      it('rejects HTML tags regardless of case or leading space after <', () => {
        expect(validatePlainTextInput('<  IMG src="x.png" />')).toEqual({
          valid: false,
          reason: REASONS.htmlEmbed,
        });
        expect(validatePlainTextInput('<SCRIPT>console.log(1)</SCRIPT>')).toEqual({
          valid: false,
          reason: REASONS.htmlEmbed,
        });
      });
    });

    describe('Markdown link and image rejection', () => {
      it('rejects markdown links and images with or without alt text and titles', () => {
        const samples = [
          '[notlar](belge.pdf)',
          '[](hedef)',
          '[bağlantı]( dosya.txt "açıklama" )',
          '![görsel](foto.png)',
          '![](resim.jpg)',
          '![Türkçe başlık 😊]( yol/resim.webp "örnek başlık" )',
        ];

        for (const sample of samples) {
          expect(validatePlainTextInput(`İçerik: ${sample}`)).toEqual({
            valid: false,
            reason: REASONS.markdown,
          });
        }
      });
    });

    describe('URL rejection', () => {
      it('rejects http, https, ftp, mailto, file, and www URLs', () => {
        const urls = [
          'http://example.com',
          'https://ornek.com/sayfa?a=1',
          'ftp://files.example.com/veri.txt',
          'mailto:test@example.com',
          'file:///Users/veli/not.txt',
          'www.example.com',
          'www.alt.example.co.uk/yol',
        ];

        for (const url of urls) {
          expect(validatePlainTextInput(`Bakınız: ${url} 😊`)).toEqual({
            valid: false,
            reason: REASONS.url,
          });
        }
      });

      it('matches URLs case-insensitively', () => {
        expect(validatePlainTextInput('HTTPS://EXAMPLE.COM')).toEqual({
          valid: false,
          reason: REASONS.url,
        });
        expect(validatePlainTextInput('WWW.Example.Org')).toEqual({
          valid: false,
          reason: REASONS.url,
        });
        expect(validatePlainTextInput('MAILTO:destek@ornek.com')).toEqual({
          valid: false,
          reason: REASONS.url,
        });
      });
    });

    describe('rule precedence', () => {
      it('prioritizes data URI over HTML embed, HTML embed over markdown, and markdown over URL', () => {
        expect(validatePlainTextInput('<img src="data:image/png;base64,AAAA">')).toEqual({
          valid: false,
          reason: REASONS.dataUri,
        });

        expect(validatePlainTextInput('<a href="https://example.com">[link](https://example.com)</a>')).toEqual({
          valid: false,
          reason: REASONS.htmlEmbed,
        });

        expect(validatePlainTextInput('[site](https://example.com)')).toEqual({
          valid: false,
          reason: REASONS.markdown,
        });
      });
    });
  });
});
