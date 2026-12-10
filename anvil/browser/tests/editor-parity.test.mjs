import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withBrowser } from './browser.mjs';

async function complete(page, sources) {
    return page.evaluate(async sources => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/main.py';
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Main\n', '/app/client_code/__init__.py': '',
            '/app/client_code/main.py': '', '/app/client_code/library.py': 'choice_imported = 42\n',
        } });
        try {
            const results = [];
            for (const marked of sources) {
                const offset = marked.indexOf('¦');
                const source = marked.replace('¦', '');
                const lines = source.slice(0, offset).split('\n');
                await session.openDocument(uri, source);
                const answer = await session.query('textDocument/completion', { textDocument: { uri },
                    position: { line: lines.length - 1, character: lines.at(-1).length },
                    context: { autoImport: false } });
                results.push(answer.result.items);
            }
            return results;
        } finally { session.dispose(); }
    }, sources);
}

test('event names exclude unrelated variables while handler arguments retain them', () => withBrowser(async page => {
    const prefix = 'from anvil import Button\nbutton = Button()\nlocal_value = 42\n';
    const [events, handlers, partial] = await complete(page, [prefix + 'button.add_event_handler(¦)',
        prefix + 'button.add_event_handler("click", ¦)', prefix + 'button.add_event_handler(cl¦)']);
    assert.deepEqual(events.map(item => item.label).sort(), ['"click"', '"hide"', '"show"']);
    assert(handlers.some(item => item.label === 'local_value'));
    assert.deepEqual(partial.map(item => item.label), ['"click"']);
    assert.equal(partial[0].textEdit.newText, '"click"');
    assert.equal(partial[0].textEdit.range.end.character - partial[0].textEdit.range.start.character, 2);
}));

test('locals rank above module bindings and imports', () => withBrowser(async page => {
    const [items] = await complete(page, ['from .library import choice_imported\nchoice_global = 42\n' +
        'def probe():\n    choice_local = 42\n    choice_¦']);
    const labels = items.map(item => item.label);
    assert(labels.indexOf('choice_local') < labels.indexOf('choice_global'), JSON.stringify(labels));
    assert(labels.indexOf('choice_local') < labels.indexOf('choice_imported'), JSON.stringify(labels));
}));

test('own instance members rank above inherited members and expand from self prefixes', () => withBrowser(async page => {
    const prefix = 'class Base:\n    def inherited_a(self): pass\nclass Child(Base):\n' +
        '    def z_local(self): pass\n    def probe(self):\n        ';
    const [members, expanded] = await complete(page, [prefix + 'self.¦', prefix + 'sel¦']);
    const labels = members.map(item => item.label);
    assert(labels.includes('z_local') && labels.includes('inherited_a'), JSON.stringify(labels));
    assert(labels.indexOf('z_local') < labels.indexOf('inherited_a'), JSON.stringify(labels));
    assert(expanded.some(item => item.label === 'self'));
    assert(expanded.some(item => item.label === 'self.z_local'), JSON.stringify(expanded.map(item => item.label)));
    assert(expanded.some(item => item.label === 'self.inherited_a'));
}));

test('property setter decorators expand from @ and a partial property name', () => withBrowser(async page => {
    const prefix = 'class Other:\n    @property\n    def elsewhere(self): return 0\n' +
        'class Example:\n    @property\n    def foo(self): return 42\n    ';
    const [bare, partial, member] = await complete(page, [prefix + '@¦', prefix + '@f¦', prefix + '@foo.¦']);
    for (const items of [bare, partial]) {
        const setter = items.find(item => item.label === 'foo.setter');
        assert(setter, JSON.stringify(items.map(item => item.label)));
        assert.equal(setter.textEdit.newText, 'foo.setter');
        assert.equal(setter.data.insertParentheses, false);
        assert(!items.some(item => item.label === 'elsewhere.setter'));
    }
    assert.equal(partial.find(item => item.label === 'foo.setter').textEdit.range.start.character, 5);
    assert(member.some(item => item.label === 'setter'));
}));

test('@handle and literal API arguments complete quoted literals without opening quotes', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/Home/__init__.py';
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': JSON.stringify({
                package_name: 'Main',
                secrets: { api_key: { type: 'secret' }, enc_key: { type: 'key' } },
                db_schema: { people: { columns: [{ name: 'name', type: 'string' }] } },
            }),
            '/app/server_code/srv.py': 'import anvil.server\n@anvil.server.callable\ndef my_func(x: int) -> int: return x\n',
            '/app/client_code/Home/__init__.py': '',
            '/app/client_code/Home/form_template.yaml': JSON.stringify({
                class_name: 'Home', container: { type: 'ColumnPanel' },
                components: [{ name: 'button_1', type: 'Button', properties: {} }],
            }),
        } });
        const header = 'from ._anvil_designer import HomeTemplate\nimport anvil, anvil.server, anvil.secrets\nfrom anvil import handle\nfrom anvil.tables import app_tables\nlocal_value = 42\nname_col = "name"\nclass Home(HomeTemplate):\n';
        const query = async marked => {
            const offset = marked.indexOf('¦');
            const source = marked.replace('¦', '');
            const lines = source.slice(0, offset).split('\n');
            await session.openDocument(uri, source);
            return (await session.query('textDocument/completion', {
                textDocument: { uri },
                position: { line: lines.length - 1, character: lines.at(-1).length },
                context: { autoImport: false },
            })).result.items;
        };
        try {
            return {
                handleEmptyFirst: await query(header + '    @handle(¦)\n    def f(self, **e): pass\n'),
                handleBareFirst: await query(header + '    @handle(bu¦)\n    def f(self, **e): pass\n'),
                handleEmptyBeforeComma: await query(header + '    @handle(¦, "click")\n    def f(self, **e): pass\n'),
                handleEmptySecond: await query(header + '    @handle("button_1", ¦)\n    def f(self, **e): pass\n'),
                handleEmptySecondUnclosed: await query(header + '    @handle("button_1", ¦\n    def f(self, **e): pass\n'),
                handleNoComma: await query(header + '    @handle("button_1" ¦)\n    def f(self, **e): pass\n'),
                handleBareSecond: await query(header + '    @handle("button_1", cl¦)\n    def f(self, **e): pass\n'),
                handleThirdSlotAfterEmpty: await query(header + '    @handle("button_1", , cl¦)\n    def f(self, **e): pass\n'),
                handleParenFirstQuoted: await query(header + '    @handle(("button_1"), "cl¦")\n    def f(self, **e): pass\n'),
                handleParenSecondQuoted: await query(header + '    @handle("button_1", ("cl¦"))\n    def f(self, **e): pass\n'),
                handleParenFirstEmptySecond: await query(header + '    @handle(("button_1"), ¦)\n    def f(self, **e): pass\n'),
                handleCommentedCommaQuoted: await query(header + '    @handle(\n        # Component, then event\n        "button_1", "cl¦",\n    )\n    def f(self, **e): pass\n'),
                handleCommentedEmptySecond: await query(header + '    @handle(\n        "button_1", # Button handler\n        ¦\n    )\n    def f(self, **e): pass\n'),
                handleInsideComment: await query(header + '    @handle("button_1", # Button handler ¦\n    )\n    def f(self, **e): pass\n'),
                eventBeforeComma: await query(header + '    def f(self):\n        self.button_1.add_event_handler(¦, self.f)\n'),
                openFormBeforeComma: await query(header + '    def f(self):\n        anvil.open_form(¦, x=1)\n'),
                openFormBare: await query(header + '    def f(self):\n        anvil.open_form(Ho¦)\n'),
                rpcBare: await query(header + '    def f(self):\n        anvil.server.call(my_¦)\n'),
                rpcBeforeComma: await query(header + '    def f(self):\n        anvil.server.call(¦, 1)\n'),
                secretKwEmpty: await query(header + '    def f(self):\n        anvil.secrets.get_secret(secret_name=¦)\n'),
                secretKwBare: await query(header + '    def f(self):\n        anvil.secrets.get_secret(secret_name=ap¦)\n'),
                keyKwEmpty: await query(header + '    def f(self):\n        anvil.secrets.encrypt_with_key(key_name=¦, value="x")\n'),
                alignBare: await query(header + '    def f(self):\n        self.button_1.align = le¦\n'),
                rowKeyBare: await query(header + '    def f(self):\n        row = app_tables.people.get()\n        assert row is not None\n        row[na¦]\n'),
            };
        } finally { session.dispose(); }
    });
    const labels = items => items.map(item => item.label);
    assert.deepEqual(labels(result.handleEmptyFirst), ['"button_1"']);
    assert.deepEqual(labels(result.handleBareFirst), ['"button_1"']);
    assert.equal(result.handleBareFirst[0].textEdit.newText, '"button_1"');
    assert.equal(result.handleBareFirst[0].textEdit.range.end.character - result.handleBareFirst[0].textEdit.range.start.character, 2);
    assert.deepEqual(labels(result.handleEmptyBeforeComma), ['"button_1"']);
    assert.deepEqual(labels(result.handleEmptySecond).sort(), ['"click"', '"hide"', '"show"']);
    assert.deepEqual(labels(result.handleEmptySecondUnclosed).sort(), ['"click"', '"hide"', '"show"']);
    assert.deepEqual(labels(result.handleNoComma), []);
    assert.deepEqual(labels(result.handleBareSecond), ['"click"']);
    assert.equal(result.handleBareSecond[0].textEdit.newText, '"click"');
    assert.equal(result.handleBareSecond[0].textEdit.range.end.character - result.handleBareSecond[0].textEdit.range.start.character, 2);
    assert(!labels(result.handleThirdSlotAfterEmpty).includes('"click"'));
    assert.deepEqual(labels(result.handleParenFirstQuoted), ['click']);
    assert.deepEqual(labels(result.handleParenSecondQuoted), ['click']);
    assert.deepEqual(labels(result.handleParenFirstEmptySecond).sort(), ['"click"', '"hide"', '"show"']);
    assert.deepEqual(labels(result.handleCommentedCommaQuoted), ['click']);
    assert.deepEqual(labels(result.handleCommentedEmptySecond).sort(), ['"click"', '"hide"', '"show"']);
    assert(!labels(result.handleInsideComment).includes('"click"'));
    assert.deepEqual(labels(result.eventBeforeComma).sort(), ['"click"', '"hide"', '"show"']);
    assert.equal(result.openFormBeforeComma[0].label, '"Home"');
    assert(labels(result.openFormBeforeComma).includes('local_value'));
    assert.equal(result.openFormBare[0].label, '"Home"');
    assert.equal(result.openFormBare[0].textEdit.range.end.character - result.openFormBare[0].textEdit.range.start.character, 2);
    assert(labels(result.openFormBare).includes('Home'));
    assert.equal(result.rpcBare[0].label, '"my_func"');
    assert.equal(result.rpcBare[0].textEdit.range.end.character - result.rpcBare[0].textEdit.range.start.character, 3);
    assert.equal(result.rpcBeforeComma[0].label, '"my_func"');
    assert.equal(result.secretKwEmpty[0].label, '"api_key"');
    assert.equal(result.secretKwBare[0].label, '"api_key"');
    assert.equal(result.secretKwBare[0].textEdit.range.end.character - result.secretKwBare[0].textEdit.range.start.character, 2);
    assert.equal(result.keyKwEmpty[0].label, '"enc_key"');
    assert.equal(result.alignBare[0].label, '"left"');
    assert.equal(result.alignBare[0].textEdit.range.end.character - result.alignBare[0].textEdit.range.start.character, 2);
    assert(labels(result.alignBare).includes('len'));
    assert.equal(result.rowKeyBare[0].label, '"name"');
    assert.equal(result.rowKeyBare[0].textEdit.range.end.character - result.rowKeyBare[0].textEdit.range.start.character, 2);
    assert(labels(result.rowKeyBare).includes('name_col'));
}));
