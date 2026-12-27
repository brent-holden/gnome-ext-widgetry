// Record-list validation and the lenient configuration-error surface.
import GLib from 'gi://GLib';

import {
    normalizeConfig, onlyPositionsChanged, validateConfig,
} from '../../gnome-extension/lib/config.js';
import {
    parseEventRecord, parseTrashExceptionRecord, parseTrashRuleRecord,
    recordErrors, validateEventRecord, validateTrashExceptionRecord,
    validateTrashRuleRecord,
} from '../../gnome-extension/lib/records.js';
import {assert, assertEqual, describe, it} from './harness.js';

const zoneExists = name => GLib.TimeZone.new_identifier(name) !== null;

function configWith(type, options) {
    return {
        schema_version: 1,
        widgets: [{id: 'w', type, options}],
    };
}

describe('record validation', () => {
    it('accepts canonical countdown events and applies defaults', () => {
        const event = parseEventRecord(
            '{"title":"Release","date":"2026-12-31","yearly":true,"notify":true}');
        assertEqual(event, {
            title: 'Release', date: '2026-12-31', time: '00:00',
            yearly: true, url: '', notify: true,
        });
        assertEqual(validateEventRecord('{"title":"","date":"2026-02-30"}'),
            'needs a title of 1-80 printable characters');
        assertEqual(validateEventRecord('{"title":"x","date":"2026-02-30"}'),
            'needs a real date as YYYY-MM-DD');
        assertEqual(validateEventRecord(
            '{"title":"x","date":"2026-01-01","url":"ftp://example.com"}'),
        'url must be an http(s) address');
        assertEqual(validateEventRecord('{"title":"x","date":"2026-01-01","extra":1}'),
            'has unknown field "extra"');
    });

    it('accepts the three trash rule shapes and rejects mixed schedules', () => {
        assertEqual(parseTrashRuleRecord('{"types":["trash"],"weekly":["mon","thu"]}'), {
            types: ['trash'], time: '07:00', weekly: ['mon', 'thu'],
        });
        assertEqual(parseTrashRuleRecord(
            '{"type":"recycling","biweekly":"2026-01-05","time":"18:30"}'), {
            types: ['recycling'], time: '18:30', biweekly: '2026-01-05',
        });
        assertEqual(parseTrashRuleRecord('{"types":["yard"],"monthly":[1,15]}'), {
            types: ['yard'], time: '07:00', monthly: [1, 15],
        });
        assertEqual(validateTrashRuleRecord(
            '{"types":["x"],"weekly":["mon"],"monthly":[1]}'),
        'use exactly one of weekly, biweekly, or monthly');
        assertEqual(validateTrashRuleRecord('{"types":["x"],"weekly":["funday"]}'),
            'weekdays must be sun, mon, tue, wed, thu, fri, or sat');
        assertEqual(validateTrashRuleRecord('{"types":["x"],"monthly":[32]}'),
            'monthly days must be whole numbers from 1 to 31');
        assertEqual(validateTrashRuleRecord('{"types":[],"weekly":["mon"]}'),
            'types must be a list of 1-4 names');
    });

    it('validates exception dates and replacements', () => {
        assertEqual(parseTrashExceptionRecord('{"date":"2026-12-25","skip":true}'), {
            date: '2026-12-25', skip: true,
        });
        assertEqual(parseTrashExceptionRecord(
            '{"date":"2026-12-26","types":["recycling"],"note":"One day late"}'), {
            date: '2026-12-26', skip: false, types: ['recycling'], note: 'One day late',
        });
        assertEqual(validateTrashExceptionRecord('{"date":"2026-12-26"}'),
            'use skip: true or a replacement types list');
    });
});

describe('record errors in lenient normalization', () => {
    it('keeps valid lines and exposes invalid ones without serializing them', () => {
        const config = configWith('trash', {
            rules: ['{"types":["trash"],"weekly":["mon"]}', 'not json'],
            exceptions: ['{"date":"2026-12-25","skip":true}', '{"date":"bad"}'],
            ics_file: '', notify: false, notify_when: 'evening',
        });
        const normalized = normalizeConfig(config);
        const options = normalized.widgets[0].options;
        assertEqual(options.rules, ['{"types":["trash"],"weekly":["mon"]}']);
        assertEqual(options.exceptions, ['{"date":"2026-12-25","skip":true}']);
        assertEqual(recordErrors(options, 'rules'), ['not json']);
        assertEqual(recordErrors(options, 'exceptions'), ['{"date":"bad"}']);
        assert(!JSON.stringify(normalized).includes('_record_errors'),
            'error metadata must not be written back to config.json');
        assert(!validateConfig(config, zoneExists).ok,
            'strict validation still rejects the same file');
    });

    it('preserves countdown event errors for the card', () => {
        const config = configWith('countdown', {
            events: ['{"title":"Ok","date":"2026-12-31"}', '{"title":"","date":"bad"}'],
        });
        const options = normalizeConfig(config).widgets[0].options;
        assertEqual(options.events, ['{"title":"Ok","date":"2026-12-31"}']);
        assertEqual(recordErrors(options, 'events'), ['{"title":"","date":"bad"}']);
    });

    it('treats a change to invalid lines as more than a move', () => {
        const make = bad => normalizeConfig(configWith('trash', {
            rules: ['{"types":["trash"],"weekly":["mon"]}', bad],
            exceptions: [], ics_file: '', notify: false, notify_when: 'evening',
        }));
        const first = make('bad one');
        const second = make('bad two');
        assertEqual(onlyPositionsChanged(first, second), false);
        assertEqual(onlyPositionsChanged(first, make('bad one')), true);
    });
});