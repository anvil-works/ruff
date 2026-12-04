import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withBrowser } from './browser.mjs';

function applyEdits(source, edits) {
    const offset = position => source.split('\n').slice(0, position.line).reduce((n, line) => n + line.length + 1, 0) + position.character;
    for (const edit of [...edits].sort((a, b) => offset(b.range.start) - offset(a.range.start)))
        source = source.slice(0, offset(edit.range.start)) + edit.newText + source.slice(offset(edit.range.end));
    return source;
}

test('moving a Form package preserves incoming and outgoing imports and Form references', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/Checkout/__init__.py';
        const files = {
            '/app/anvil.yaml': 'package_name: Shop\nstartup_form: Checkout\n',
            '/app/client_code/__init__.py': '',
            '/app/client_code/Checkout/__init__.py': 'from ._anvil_designer import CheckoutTemplate\nfrom ..Shared import money\nfrom .Row import value\nclass Checkout(CheckoutTemplate): pass\n',
            '/app/client_code/Checkout/form_template.yaml': 'class_name: Checkout\ncontainer: {type: ColumnPanel}\n',
            '/app/client_code/Checkout/Row.py': 'value = 1\n',
            '/app/client_code/Checkout/Implicit/__init__.py': '',
            '/app/client_code/Checkout/Implicit/Line.py': '',
            '/app/client_code/Features/__init__.py': 'Checkout = 42\n',
            '/app/client_code/Shared.py': 'money = 42\n',
            '/app/client_code/Main.py': 'from .Checkout import Checkout as Screen\nfrom . import Checkout as package\nimport Shop.Checkout as checkout\nimport Shop.Checkout.Implicit as implicit\nfrom Shop.Checkout._anvil_designer import CheckoutTemplate\n',
            '/app/client_code/Main.yaml': 'container: {type: ColumnPanel}\ncomponents: [{type: Shop.Checkout, name: checkout}]\n',
        };
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files });
        try {
            const sourceUris = Object.keys(files).filter(path => path.endsWith('.py') && !path.endsWith('/Implicit/__init__.py'))
                .map(path => 'file://' + path);
            const move = { uri, destination: 'Features.Checkout', sourceUris };
            const { result: { edit } } = await session.query('anvil/moveResource', move);
            await session.updateFiles({
                '/app/client_code/__init__.py': 'from .Checkout import Checkout\n',
                '/app/client_code/Main.py': 'from . import Checkout\nCheckout()\n',
            });
            const { result: reexport } = await session.query('anvil/moveResource', move);
            await session.updateFiles({ '/app/client_code/__init__.py': '' });
            await session.updateFiles({ '/app/client_code/Main.py': 'import Shop.Checkout\nShop.Checkout.Checkout()\n' });
            const { result: fallback } = await session.query('anvil/moveResource', move);
            await session.updateFiles({
                '/app/client_code/Features/__init__.py': 'from ..Checkout import Checkout\n',
                '/app/client_code/Main.py': 'from . import Checkout as package\npackage.Checkout()\n',
            });
            const { result: destinationReexport } = await session.query('anvil/moveResource', move);
            await session.updateFiles({
                '/app/client_code/Main.py': 'import Shop.Checkout as package\npackage.Checkout()\n',
            });
            const { result: aliasedReexport } = await session.query('anvil/moveResource', move);
            const facade = '/app/client_code/Features/facade.py';
            await session.updateFiles({
                '/app/client_code/Features/__init__.py': 'from .facade import screen as Checkout\n',
                [facade]: 'from ..Checkout import Checkout as screen\n',
            });
            const { result: facadeReexport } = await session.query('anvil/moveResource', {
                ...move, sourceUris: [...sourceUris, 'file://' + facade],
            });
            await session.updateFiles({
                '/app/client_code/Features/__init__.py': 'from . import facade\nCheckout = facade.screen\n',
            });
            const { result: facadeAssignment } = await session.query('anvil/moveResource', {
                ...move, sourceUris: [...sourceUris, 'file://' + facade],
            });

            const looseForm = '/app/client_code/Loose.py';
            const designerImport = 'from Shop._anvil_designer import LooseTemplate\n';
            await session.updateFiles({
                '/app/client_code/Features/__init__.py': files['/app/client_code/Features/__init__.py'],
                [facade]: null,
                '/app/client_code/Main.py': designerImport,
                [looseForm]: designerImport + 'class Loose(LooseTemplate): pass\n',
                '/app/client_code/Loose.yaml': 'container: {type: ColumnPanel}\n',
            });
            const { result: fileForm } = await session.query('anvil/moveResource', {
                uri: 'file://' + looseForm, destination: 'Features.Loose', sourceUris: [...sourceUris, 'file://' + looseForm],
            });
            const serverOverride = '/app/server_code/Checkout/__init__.py';
            await session.updateFiles({
                '/app/client_code/Main.py': 'from .Checkout import Checkout as Screen\n',
                [serverOverride]: 'class Checkout: pass\n',
            });
            const { result: runtimeConflict } = await session.query('anvil/moveResource', {
                ...move, sourceUris: [...sourceUris, 'file://' + serverOverride],
            });
            await session.updateFiles({
                [serverOverride]: null,
                '/app/client_code/__init__.py': "__all__ = ['Checkout']\n",
                '/app/client_code/Main.py': 'from Shop import *\npackage = Checkout\n',
            });
            const { result: wildcardImport } = await session.query('anvil/moveResource', move);
            await session.updateFiles({ '/app/client_code/__init__.py': '' });
            const dependency = '/app/.anvil/deps/LIB';
            const launcher = dependency + '/client_code/launcher.py';
            await session.updateFiles({
                '/app/client_code/Main.py': files['/app/client_code/Main.py'],
                '/app/.anvil/dependencies.json': JSON.stringify({ roots: [dependency], ids: { LIB: dependency } }),
                [dependency + '/anvil.yaml']: 'package_name: Widgets\n',
                [launcher]: 'from anvil import open_form\nopen_form("Checkout")\n',
            });
            const { result: readOnly } = await session.query('anvil/moveResource', {
                ...move, sourceUris: [...sourceUris, 'file://' + launcher],
            });
            await session.updateFiles({ '/app/client_code/Features/Checkout.py': '' });
            const collision = await session.query('anvil/moveResource', move).then(() => null, error => String(error));
            return { edit, files, uri, fallback, collision, reexport, readOnly, destinationReexport, aliasedReexport,
                facadeReexport, facadeAssignment, fileForm, runtimeConflict, wildcardImport };
        } finally { session.dispose(); }
    });
    const { edit, files, uri } = result;
    const updated = path => applyEdits(files[new URL(path).pathname],
        edit.documentChanges.find(change => change.textDocument.uri === path)?.edits ?? []);
    assert.equal(updated(uri), 'from ._anvil_designer import CheckoutTemplate\nfrom ...Shared import money\nfrom .Row import value\nclass Checkout(CheckoutTemplate): pass\n');
    assert.equal(updated('file:///app/client_code/Main.py'), 'from .Features.Checkout import Checkout as Screen\nimport Shop.Features.Checkout as package\nimport Shop.Features.Checkout as checkout\nimport Shop.Features.Checkout.Implicit as implicit\nfrom Shop.Features.Checkout._anvil_designer import CheckoutTemplate\n');
    assert.deepEqual(edit.resourceRenames.map(({ oldName, newName }) => [oldName, newName]), [
        ['Checkout', 'Features.Checkout'], ['Checkout.Row', 'Features.Checkout.Row'],
        ['Checkout.Implicit.Line', 'Features.Checkout.Implicit.Line'],
    ]);
    assert(edit.formEdits.some(field => field.before === 'Shop.Checkout' && field.after === 'Shop.Features.Checkout'));
    assert(edit.configEdits.some(field => field.before === 'Checkout' && field.after === 'Features.Checkout'));
    assert.deepEqual(result.fallback.pythonUpdateBlocked, {
        file: 'client_code/Main.py',
        line: 1,
        message: 'The import Shop.Checkout needs an alias before it can be updated.',
    });
    assert.deepEqual(result.fallback.edit, { ...edit, documentChanges: [] });
    assert.match(result.collision, /Move destination is in use/);
    assert.equal(result.readOnly.pythonUpdateBlocked.file, 'Widgets/launcher.py');
    assert.match(result.readOnly.pythonUpdateBlocked.message, /read-only file/);
    assert.equal(result.readOnly.pythonUpdateBlocked.line, 2);
    assert.deepEqual(result.readOnly.edit, result.fallback.edit);
    assert.match(result.runtimeConflict.pythonUpdateBlocked?.message ?? '', /server code/);
    assert.deepEqual(result.runtimeConflict.edit, result.fallback.edit);
    assert.match(result.wildcardImport.pythonUpdateBlocked?.message ?? '', /wildcard/);
    assert.deepEqual(result.wildcardImport.edit, result.fallback.edit);
    for (const plan of [result.destinationReexport, result.aliasedReexport, result.facadeReexport, result.facadeAssignment]) {
        assert.match(plan.pythonUpdateBlocked?.message ?? '', /destination package/);
        assert.deepEqual(plan.edit, result.fallback.edit);
    }
    assert.equal(result.fileForm.pythonUpdateBlocked, undefined);
    for (const file of ['/Main.py', '/Loose.py']) {
        const change = result.fileForm.edit.documentChanges.find(change => change.textDocument.uri.endsWith(file));
        assert.equal(applyEdits('from Shop._anvil_designer import LooseTemplate\n', change.edits),
            'from Shop.Features._anvil_designer import LooseTemplate\n');
    }
    assert(!result.reexport.edit.documentChanges.some(change => change.textDocument.uri.endsWith('/Main.py')));
    const root = result.reexport.edit.documentChanges.find(change => change.textDocument.uri.endsWith('/client_code/__init__.py'));
    assert.equal(applyEdits('from .Checkout import Checkout\n', root.edits), 'from .Features.Checkout import Checkout\n');
}));

test('moving a Form updates literal PDF, route and FormResponse names while preserving quote style', () => withBrowser(async page => {
    const source = [
        'from anvil.pdf import PDFRenderer, render_form as pdf',
        'from anvil.server import AppResponder, FormResponse',
        'pdf("Home", "Home", form_name="Home")',
        "PDFRenderer().render_form('Home')",
        'AppResponder().load_form("Home", "Home")',
        "AppResponder().load_form(form='Home', form_name='Home')",
        'FormResponse("Home")',
        "FormResponse(form_name='Home')",
        'FormResponse("""Home""")',
        'AppResponder.load_form(AppResponder(), "Home")',
        "PDFRenderer.render_form(PDFRenderer(), 'Home')",
        'name = "Home"',
        'AppResponder().load_form(name, title="Home")',
        'pdf(form_name="Home")',
        'def load_form(form_name): pass',
        'load_form(form_name="Home")',
    ].join('\n');
    const result = await page.evaluate(async source => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/Home.py';
        const caller = 'file:///app/server_code/report.py';
        const clientCaller = 'file:///app/client_code/caller.py';
        const serverHelper = 'file:///app/server_code/helper.py';
        const session = new BrowserAnalysisSession({ rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Shop\n',
            '/app/client_code/Home.py': 'from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate): pass\n',
            '/app/client_code/Home.yaml': 'container: {type: ColumnPanel}\n',
            '/app/client_code/Features/__init__.py': '',
            '/app/client_code/caller.py': 'from anvil import open_form\nopen_form(*["Other"], form="Home")\n',
            '/app/server_code/Features/__init__.py': '',
            '/app/server_code/helper.py': 'VALUE = 1\n',
            '/app/server_code/report.py': source + '\nfrom .helper import VALUE',
        } });
        try {
            const updated = (await session.query('anvil/moveResource', {
                uri, destination: 'Features.Home', sourceUris: [uri, caller, clientCaller, serverHelper],
            })).result;
            const serverMove = (await session.query('anvil/moveResource', {
                uri: serverHelper, destination: 'Features.helper', sourceUris: [uri, caller, clientCaller, serverHelper],
            })).result;
            const probeStarred = async (file, code) => {
                await session.updateFiles({ '/app/server_code/report.py': '', '/app/client_code/caller.py': '', [file]: code });
                const move = (await session.query('anvil/moveResource', {
                    uri, destination: 'Features.Home', sourceUris: [uri, caller, clientCaller, serverHelper],
                })).result;
                const rename = (await session.query('anvil/renameResource', {
                    uri, newName: 'Welcome', sourceUris: [uri, caller, clientCaller, serverHelper],
                })).result;
                return { move, rename };
            };
            const crStarred = await probeStarred(
                '/app/server_code/report.py',
                'from anvil.server import AppResponder\rAppResponder.load_form(*[AppResponder(), "Other"], "Home")\r'
            );
            const openFormPositionalStarred = await probeStarred(
                '/app/client_code/caller.py',
                'from anvil import open_form\nopen_form(*[], "Home")\n'
            );
            return { updated, serverMove, crStarred, openFormPositionalStarred };
        } finally { session.dispose(); }
    }, source);
    const { updated, serverMove, crStarred, openFormPositionalStarred } = result;
    assert.equal(updated.pythonUpdateBlocked, undefined);
    const caller = updated.edit.documentChanges.find(change => change.textDocument.uri.endsWith('/report.py'));
    assert.equal(applyEdits(source + '\nfrom .helper import VALUE', caller?.edits ?? []), [
        'from anvil.pdf import PDFRenderer, render_form as pdf',
        'from anvil.server import AppResponder, FormResponse',
        'pdf("Features.Home", "Home", form_name="Home")',
        "PDFRenderer().render_form('Features.Home')",
        'AppResponder().load_form("Features.Home", "Home")',
        "AppResponder().load_form(form='Home', form_name='Home')",
        'FormResponse("Features.Home")',
        "FormResponse(form_name='Home')",
        'FormResponse("""Features.Home""")',
        'AppResponder.load_form(AppResponder(), "Features.Home")',
        "PDFRenderer.render_form(PDFRenderer(), 'Features.Home')",
        'name = "Home"',
        'AppResponder().load_form(name, title="Home")',
        'pdf(form_name="Home")',
        'def load_form(form_name): pass',
        'load_form(form_name="Home")',
        'from .helper import VALUE',
    ].join('\n'));
    // Keyword arguments forwarded to Form constructors (like form="Home") are untouched.
    assert.equal(updated.edit.documentChanges.find(change => change.textDocument.uri.endsWith('/caller.py')), undefined);
    assert.equal(serverMove.pythonUpdateBlocked, undefined);
    assert.deepEqual(serverMove.edit.resourceRenames, [{
        uri: 'file:///app/server_code/helper.py', oldName: 'helper', newName: 'Features.helper',
    }]);
    const serverCaller = serverMove.edit.documentChanges.find(change => change.textDocument.uri.endsWith('/report.py'));
    assert.match(applyEdits(source + '\nfrom .helper import VALUE', serverCaller?.edits ?? ''), /from \.Features\.helper import VALUE/);
    for (const [probe, file] of [
        [crStarred, '/report.py'],
        [openFormPositionalStarred, '/caller.py'],
    ]) {
        assert.match(probe.move.pythonUpdateBlocked?.message ?? '', /starred argument/);
        assert.deepEqual(probe.move.edit.documentChanges, []);
        assert.equal(probe.rename.documentChanges.find(change => change.textDocument.uri.endsWith(file)), undefined);
    }
}));

test('rename preparation rejects readonly API members while preserving local aliases and Designer components', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/Home.py';
        const code = 'from ._anvil_designer import HomeTemplate\nfrom anvil import open_form\nfrom anvil import open_form as show_form\nclass Home(HomeTemplate):\n    def run(self):\n        open_form("Home")\n        show_form("Home")\n        self.refresh_data_bindings()\n        self.button.text = "Hi"\n';
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\n', '/app/client_code/__init__.py': '',
            '/app/client_code/Home.py': code,
            '/app/client_code/Home.yaml': 'container: {type: ColumnPanel}\ncomponents: [{name: button, type: Button}]\n',
        } });
        const params = name => {
            const offset = code.indexOf(name) + 1;
            const before = code.slice(0, offset).split('\n');
            return { textDocument: { uri }, position: { line: before.length - 1, character: before.at(-1).length } };
        };
        try {
            const prepared = {};
            for (const name of ['open_form(', 'refresh_data_bindings(', 'show_form(', 'button.text'])
                prepared[name] = (await session.query('textDocument/prepareRename', params(name))).result;
            const alias = (await session.query('textDocument/rename', { ...params('show_form('), newName: 'launch_form' })).result;
            const component = (await session.query('textDocument/rename', { ...params('button.text'), newName: 'submit' })).result;
            return { prepared, alias, component, source: (await session.readSource(uri)).result.text, code };
        } finally { session.dispose(); }
    });
    assert.equal(result.prepared['open_form('], null);
    assert.equal(result.prepared['refresh_data_bindings('], null);
    assert(result.prepared['show_form(']?.range);
    assert(result.prepared['button.text']?.range);
    assert(result.alias.documentChanges.every(change => change.textDocument.uri === 'file:///app/client_code/Home.py'));
    const aliased = applyEdits(result.code, result.alias.documentChanges[0].edits);
    assert.match(aliased, /from anvil import open_form as launch_form/);
    assert.match(aliased, /launch_form\("Home"\)/);
    assert.match(aliased, /        open_form\("Home"\)/);
    assert.deepEqual(result.component.componentRenames, [{ formUri: 'file:///app/client_code/Home.py', oldName: 'button', newName: 'submit', eventHandlers: {} }]);
    assert.equal(result.source, result.code);
}));

test('module rename follows resolved imports and preserves explicit aliases and server overrides', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/library.py';
        const main = 'from . import library\nfrom .library import greet\nfrom . import library as lib\nvalue = library.greet()\nother = lib.greet()\n';
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\n',
            '/app/client_code/__init__.py': '',
            '/app/client_code/library.py': 'def greet(): return "client"\n',
            '/app/client_code/main.py': main,
            '/app/server_code/library.py': 'def greet(): return "server"\n',
            '/app/server_code/main.py': 'from . import library\nvalue = library.greet()\n',
        } });
        try {
            const answer = await session.query('anvil/renameResource', { uri, newName: 'helpers', sourceUris: [
                uri, 'file:///app/client_code/main.py', 'file:///app/server_code/library.py', 'file:///app/server_code/main.py',
            ] });
            const before = await session.readSource(uri);
            return { edit: answer.result, before: before.result.text, main };
        } finally { session.dispose(); }
    });
    assert.deepEqual(result.edit.resourceRenames, [{ uri: 'file:///app/client_code/library.py', oldName: 'library', newName: 'helpers' }]);
    const changes = result.edit.documentChanges;
    assert.deepEqual(changes.map(change => change.textDocument.uri), ['file:///app/client_code/main.py']);
    let updated = result.main;
    const offset = position => result.main.split('\n').slice(0, position.line).reduce((n, line) => n + line.length + 1, 0) + position.character;
    for (const edit of [...changes[0].edits].sort((a, b) => offset(b.range.start) - offset(a.range.start)))
        updated = updated.slice(0, offset(edit.range.start)) + edit.newText + updated.slice(offset(edit.range.end));
    assert.equal(updated, 'from . import helpers\nfrom .helpers import greet\nfrom . import helpers as lib\nvalue = helpers.greet()\nother = lib.greet()\n');
    assert.equal(result.before, 'def greet(): return "client"\n');
}));

test('component rename links Python, decorators, default handlers and binding expressions', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/Home/__init__.py';
        const code = 'from ._anvil_designer import HomeTemplate\nfrom anvil import handle as on\nclass Home(HomeTemplate):\n    @on(component_name="button", event_name="click")\n    def button_click(self, **event_args):\n        self.button.text = "Hi"\n';
        const main = 'from .Home import Home\nview = Home()\nview.button.text\n';
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\n', '/app/client_code/__init__.py': '',
            '/app/client_code/Home/__init__.py': code,
            '/app/client_code/Home/form_template.yaml': JSON.stringify({ class_name: 'Home',
                container: { type: 'ColumnPanel', components: [{ name: 'button', type: 'Button', event_bindings: { click: 'button_click' },
                    data_bindings: [{ property: 'tooltip', code: 'self.button.text' }] }] } }),
            '/app/client_code/main.py': main,
        } });
        try {
            const sidebar = (await session.query('anvil/renameComponent', { formUri: uri, componentName: 'button', newName: 'submit' })).result;
            const edit = (await session.query('textDocument/rename', { textDocument: { uri }, position: { line: 5, character: 15 }, newName: 'submit' })).result;
            return { code, main, edit, sidebar };
        }
        finally { session.dispose(); }
    });
    assert.deepEqual(result.edit, result.sidebar);
    const edits = name => result.edit.documentChanges.find(change => change.textDocument.uri.endsWith(name))?.edits ?? [];
    assert.equal(applyEdits(result.code, edits('/Home/__init__.py')), 'from ._anvil_designer import HomeTemplate\nfrom anvil import handle as on\nclass Home(HomeTemplate):\n    @on(component_name="submit", event_name="click")\n    def submit_click(self, **event_args):\n        self.submit.text = "Hi"\n');
    assert.equal(applyEdits(result.main, edits('/main.py')), 'from .Home import Home\nview = Home()\nview.submit.text\n');
    assert.deepEqual(result.edit.componentRenames, [{ formUri: 'file:///app/client_code/Home/__init__.py', oldName: 'button', newName: 'submit', eventHandlers: { button_click: 'submit_click' } }]);
    assert.equal(result.edit.bindingEdits[0].expression, 'self.button.text');
    assert.equal(applyEdits(result.edit.bindingEdits[0].expression, result.edit.bindingEdits[0].edits), 'self.submit.text');
    assert(result.edit.documentChanges.every(change => !change.textDocument.uri.includes('/.anvil/')));
}));

test('Form resource rename includes Python classes, templates, startup and custom-component references', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/Home/__init__.py';
        const home = 'from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate):\n    pass\n';
        const main = 'from .Home import Home as Home\nfrom anvil import open_form as show\nvalue = Home()\nshow("Ho" "me")\n';
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\nstartup_form: Home\nstartup: {module: Home}\ndependencies: [{dep_id: widget_library, resolution_hints: {app_id: LIB}}]\n',
            '/app/.anvil/deps/LIB/anvil.yaml': 'package_name: Widgets\n',
            '/app/.anvil/deps/LIB/client_code/Picker.py': 'from ._anvil_designer import PickerTemplate\nclass Picker(PickerTemplate): pass\n',
            '/app/.anvil/deps/LIB/client_code/Picker.yaml': 'container: {type: ColumnPanel}\nproperties: [{name: target, type: form}]\n',
            '/app/client_code/__init__.py': '',
            '/app/client_code/Home/__init__.py': home,
            '/app/client_code/Home/form_template.yaml': 'class_name: Home\ncontainer: {type: ColumnPanel}\n',
            '/app/client_code/Other/__init__.py': 'from ._anvil_designer import OtherTemplate\nclass Other(OtherTemplate): pass\n',
            '/app/client_code/Other/form_template.yaml': 'class_name: Other\ncontainer: {type: ColumnPanel}\ncomponents: [{name: child, type: "form:Home"}, {name: rows, type: RepeatingPanel, properties: {item_template: Home}}, {name: picker, type: "form:widget_library:Picker", properties: {target: Home}}]\n',
            '/app/client_code/main.py': main,
        } });
        try { return { home, main, edit: (await session.query('anvil/renameResource', { uri, newName: 'Welcome', sourceUris: [
            uri, 'file:///app/client_code/Other/__init__.py', 'file:///app/client_code/main.py',
        ] })).result }; }
        finally { session.dispose(); }
    });
    const change = name => result.edit.documentChanges.find(change => change.textDocument.uri === `file:///app/client_code/${name}`)?.edits ?? [];
    assert.equal(applyEdits(result.home, change('Home/__init__.py')), 'from ._anvil_designer import WelcomeTemplate\nclass Welcome(WelcomeTemplate):\n    pass\n');
    assert.equal(applyEdits(result.main, change('main.py')), 'from .Welcome import Welcome as Home\nfrom anvil import open_form as show\nvalue = Home()\nshow("Welcome")\n');
    assert(result.edit.formEdits.some(edit => edit.componentName === 'picker' && edit.path.join('.') === 'properties.target' && edit.after === 'Welcome'));
    assert(result.edit.formEdits.some(edit => edit.componentName === 'rows' && edit.path.join('.') === 'properties.item_template' && edit.after === 'Welcome'));
    assert(result.edit.configEdits.some(edit => edit.path.join('.') === 'startup_form' && edit.before === 'Home' && edit.after === 'Welcome'));
    assert(result.edit.configEdits.some(edit => edit.path.join('.') === 'startup.module' && edit.before === 'Home' && edit.after === 'Welcome'));
    assert(result.edit.formEdits.some(edit => edit.formUri.endsWith('/Other/__init__.py') && edit.componentName === 'child' && edit.path.join('.') === 'type' && edit.after === 'form:Welcome'));
}));

test('module rename keeps an explicit local alias even when its spelling matches the old module name', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/library.py';
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\n', '/app/client_code/__init__.py': '',
            '/app/client_code/library.py': 'answer = 42\n',
            '/app/client_code/main.py': 'from . import library as library\nvalue = library.answer\n',
        } });
        try { return (await session.query('anvil/renameResource', { uri, newName: 'helpers',
            sourceUris: [uri, 'file:///app/client_code/main.py'] })).result; }
        finally { session.dispose(); }
    });
    assert.deepEqual(result.documentChanges[0].edits, [{ range: { start: { line: 0, character: 14 }, end: { line: 0, character: 21 } }, newText: 'helpers' }]);
}));

test('ordinary startup module rename updates its configuration', () => withBrowser(async page => {
    const edit = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/entry.py';
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\nstartup: {module: entry}\n',
            '/app/client_code/__init__.py': '', '/app/client_code/entry.py': 'answer = 42\n',
        } });
        try { return (await session.query('anvil/renameResource', { uri, newName: 'start', sourceUris: [uri] })).result; }
        finally { session.dispose(); }
    });
    assert.deepEqual(edit.configEdits, [{ uri: 'file:///app/anvil.yaml', path: ['startup', 'module'], before: 'entry', after: 'start' }]);
}));

test('F2 on an event handler updates stored bindings in legacy Forms and leaves unrelated handlers alone', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/Home.py';
        const code = 'from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate):\n    def clicked(self, **event_args): pass\n';
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\n', '/app/client_code/__init__.py': '',
            '/app/client_code/Home.py': code,
            '/app/client_code/Home.yaml': 'class_name: Home\ncontainer: {type: ColumnPanel}\ncomponents: [{name: button, type: Button, event_bindings: {click: clicked}}]\n',
        } });
        try { return { code, edit: (await session.query('textDocument/rename', { textDocument: { uri }, position: { line: 2, character: 10 }, newName: 'submitted' })).result }; }
        finally { session.dispose(); }
    });
    assert.deepEqual(result.edit.eventHandlerRenames, [{ formUri: 'file:///app/client_code/Home.py', oldName: 'clicked', newName: 'submitted' }]);
    assert.equal(applyEdits(result.code, result.edit.documentChanges[0].edits), 'from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate):\n    def submitted(self, **event_args): pass\n');
}));

test('RPC rename follows implicit registrations and explicit public names without changing unrelated strings', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const serverUri = 'file:///app/server_code/jobs.py';
        const clientUri = 'file:///app/client_code/main.py';
        const server = 'import anvil.server as server\n@server.callable(require_user=True)\ndef greet(): return "Hi"\n@server.callable("pub" "lic")\ndef implementation(): return 1\n';
        const client = 'from anvil.server import call as remote\na = remote("gr" "eet")\nb = remote("public")\nc = "greet"\n';
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\n', '/app/client_code/__init__.py': '',
            '/app/server_code/jobs.py': server, '/app/client_code/main.py': client,
        } });
        try {
            const implicit = (await session.query('textDocument/rename', { textDocument: { uri: serverUri }, position: { line: 2, character: 6 }, newName: 'welcome' })).result;
            const prepared = (await session.query('textDocument/prepareRename', { textDocument: { uri: clientUri }, position: { line: 2, character: 14 } })).result;
            const explicit = (await session.query('textDocument/rename', { textDocument: { uri: clientUri }, position: { line: 2, character: 14 }, newName: 'published' })).result;
            return { implicit, explicit, prepared, server, client };
        } finally { session.dispose(); }
    });
    const updated = (edit, name, source) => applyEdits(source, edit.documentChanges.find(change => change.textDocument.uri.endsWith(name))?.edits ?? []);
    assert.equal(updated(result.implicit, '/main.py', result.client), 'from anvil.server import call as remote\na = remote("welcome")\nb = remote("public")\nc = "greet"\n');
    assert.equal(updated(result.implicit, '/jobs.py', result.server), 'import anvil.server as server\n@server.callable(require_user=True)\ndef welcome(): return "Hi"\n@server.callable("pub" "lic")\ndef implementation(): return 1\n');
    assert.equal(result.prepared.placeholder, 'public');
    assert.equal(updated(result.explicit, '/jobs.py', result.server), 'import anvil.server as server\n@server.callable(require_user=True)\ndef greet(): return "Hi"\n@server.callable("published")\ndef implementation(): return 1\n');
    assert.equal(updated(result.explicit, '/main.py', result.client), 'from anvil.server import call as remote\na = remote("gr" "eet")\nb = remote("published")\nc = "greet"\n');
}));

test('package moves include descendants and unsafe rename plans are refused without source mutations', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const home = 'from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate): pass\nclass Welcome: pass\n';
        const files = {
            '/app/anvil.yaml': 'package_name: Demo\n', '/app/client_code/__init__.py': '',
            '/app/client_code/group/__init__.py': '', '/app/client_code/group/child.py': 'value = 1\n',
            '/app/client_code/main.py': 'from .group.child import value\n',
            '/app/client_code/Home/__init__.py': home,
            '/app/client_code/Home/form_template.yaml': 'container: {type: ColumnPanel}\n',
            '/app/client_code/occupied.py': '',
            '/app/server_code/api.py': 'import anvil.server\n@anvil.server.callable\ndef greet(): pass\n',
            '/app/server_code/other.py': 'import anvil.server\n@anvil.server.callable\ndef greet(): pass\n',
            '/app/client_code/rpc.py': 'import anvil.server\nanvil.server.call("greet")\n',
        };
        const sourceUris = Object.keys(files).filter(path => path.endsWith('.py')).map(path => 'file://' + path);
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files });
        const errors = [];
        try {
            const edit = (await session.query('anvil/renameResource', { uri: 'file:///app/client_code/group/__init__.py', newName: 'folder', sourceUris })).result;
            for (const [method, params] of [
                ['anvil/renameResource', { uri: 'file:///app/client_code/Home/__init__.py', newName: 'Welcome', sourceUris }],
                ['anvil/renameResource', { uri: 'file:///app/client_code/group/__init__.py', newName: 'occupied', sourceUris }],
                ['textDocument/rename', { textDocument: { uri: 'file:///app/client_code/rpc.py' }, position: { line: 1, character: 21 }, newName: 'hello' }],
                ['anvil/renameResource', { uri: 'file:///app/client_code/group/__init__.py', newName: 'folder', sourceUris: sourceUris.filter(uri => !uri.endsWith('/main.py')) }],
            ]) {
                try { await session.query(method, params); errors.push(null); }
                catch (error) { errors.push(String(error)); }
            }
            return { edit, errors, home: (await session.readSource('file:///app/client_code/Home/__init__.py')).result.text };
        } finally { session.dispose(); }
    });
    assert.deepEqual(result.edit.resourceRenames.map(item => [item.oldName, item.newName]), [['group', 'folder'], ['group.child', 'folder.child']]);
    assert.match(result.errors[0], /Form class already exists/);
    assert.match(result.errors[1], /Resource already exists/);
    assert.match(result.errors[2], /ambiguous/);
    assert.match(result.errors[3], /read-only/);
    assert.match(result.home, /class Home\(HomeTemplate\)/);
}));

test('module rename preserves explicit aliases in their own scope only', () => withBrowser(async page => {
    const edit = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/library.py';
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\n', '/app/client_code/__init__.py': '', '/app/client_code/library.py': 'answer = 42\n',
            '/app/client_code/main.py': 'def f():\n    from . import library as library\n    return library.answer\ndef g():\n    from . import library\n    return library.answer\n',
        } });
        try { return (await session.query('anvil/renameResource', { uri, newName: 'helpers', sourceUris: [uri, 'file:///app/client_code/main.py'] })).result; }
        finally { session.dispose(); }
    });
    assert.equal(applyEdits('def f():\n    from . import library as library\n    return library.answer\ndef g():\n    from . import library\n    return library.answer\n', edit.documentChanges[0].edits), 'def f():\n    from . import helpers as library\n    return library.answer\ndef g():\n    from . import helpers\n    return helpers.answer\n');
}));

test('component rename updates inherited handler metadata and refuses a union of distinct component owners', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/Home.py';
        const files = {
            '/app/anvil.yaml': 'package_name: Demo\n', '/app/client_code/__init__.py': '',
            '/app/client_code/Home.py': 'from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate):\n    def button_click(self, **event_args): pass\n',
            '/app/client_code/Home.yaml': 'container: {type: ColumnPanel}\ncomponents: [{name: button, type: Button, event_bindings: {click: button_click}}]\n',
            '/app/client_code/Child.py': 'from .Home import Home\nfrom anvil import handle\nclass Child(Home):\n    @handle("button", "click")\n    def button_click(self, **event_args): pass\n',
            '/app/client_code/Child.yaml': 'container: {type: ColumnPanel, event_bindings: {show: button_click}}\n',
            '/app/client_code/Other.py': 'from ._anvil_designer import OtherTemplate\nclass Other(OtherTemplate): pass\n',
            '/app/client_code/Other.yaml': 'container: {type: ColumnPanel}\ncomponents: [{name: button, type: Button}]\n',
            '/app/client_code/main.py': 'from .Home import Home\nfrom .Other import Other\ndef change(view: Home | Other):\n    view.button.text = "Hi"\n',
        };
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files });
        try {
            let ambiguous;
            try { await session.query('textDocument/rename', { textDocument: { uri: 'file:///app/client_code/main.py' }, position: { line: 3, character: 11 }, newName: 'submit' }); }
            catch (error) { ambiguous = String(error); }
            let sidebarAmbiguous;
            try { await session.query('anvil/renameComponent', { formUri: uri, componentName: 'button', newName: 'submit' }); }
            catch (error) { sidebarAmbiguous = String(error); }
            await session.updateFiles({ '/app/client_code/main.py': null });
            await session.updateFiles({
                '/app/client_code/Home.py': 'from ._anvil_designer import HomeTemplate\nfrom .Other import Other\nclass Home(HomeTemplate):\n    other_view: Other\n    def button_click(self, **event_args): pass\n',
                '/app/client_code/Home.yaml': 'container: {type: ColumnPanel, data_bindings: [{property: tag, code: "(self if self.tag else self.other_view).button.text"}]}\ncomponents: [{name: button, type: Button, event_bindings: {click: button_click}}]\n',
            });
            let bindingAmbiguous;
            try { await session.query('anvil/renameComponent', { formUri: uri, componentName: 'button', newName: 'submit' }); }
            catch (error) { bindingAmbiguous = String(error); }
            await session.updateFiles({ '/app/client_code/Home.yaml': files['/app/client_code/Home.yaml'] });
            const edit = (await session.query('anvil/renameComponent', { formUri: uri, componentName: 'button', newName: 'submit' })).result;
            return { ambiguous, sidebarAmbiguous, bindingAmbiguous, edit };
        } finally { session.dispose(); }
    });
    assert.match(result.ambiguous, /ambiguous component/);
    assert.match(result.sidebarAmbiguous, /ambiguous component/);
    assert.match(result.bindingAmbiguous, /ambiguous component/);
    assert(result.edit.eventHandlerRenames.some(rename => rename.formUri.endsWith('/Child.py') && rename.oldName === 'button_click' && rename.newName === 'submit_click'));
}));

test('promoting an anonymous component updates decorators in subclasses', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\n', '/app/client_code/__init__.py': '',
            '/app/client_code/Home.py': 'from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate): pass\n',
            '/app/client_code/Home.yaml': 'container: {type: ColumnPanel}\ncomponents: [{name: $component_1, type: Button}]\n',
            '/app/client_code/child.py': 'from .Home import Home\nfrom anvil import handle\nclass Child(Home):\n    @handle("$component_1", "click")\n    def clicked(self, **event_args): pass\n',
        } });
        try { return (await session.query('anvil/renameComponent', { formUri: 'file:///app/client_code/Home.py', componentName: '$component_1', newName: 'submit' })).result; }
        finally { session.dispose(); }
    });
    assert(result.documentChanges.some(change => change.textDocument.uri.endsWith('/child.py') && change.edits.some(edit => edit.newText === '"submit"')));
}));

test('F2 on a Form primary class routes to a full Form resource rename while preserving local aliases and rejecting dependency Forms', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const homeUri = 'file:///app/client_code/Home/__init__.py';
        const mainUri = 'file:///app/client_code/main.py';
        const serverUri = 'file:///app/server_code/routes.py';
        const home = 'from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate):\n    pass\n';
        const main = [
            'from .Home import Home',
            'from .Home import Home as Screen',
            'from Widgets.Picker import Picker',
            'from anvil import open_form',
            'a = Home()',
            'b = Screen()',
            'c = Picker()',
            "open_form('Home')",
        ].join('\n') + '\n';
        const server = "from anvil.server import FormResponse\ndef handler():\n    return FormResponse('Home')\n";
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\nstartup_form: Home\ndependencies: [{dep_id: widget_library, resolution_hints: {app_id: LIB}}]\n',
            '/app/.anvil/deps/LIB/anvil.yaml': 'package_name: Widgets\n',
            '/app/.anvil/deps/LIB/client_code/Picker.py': 'from ._anvil_designer import PickerTemplate\nclass Picker(PickerTemplate): pass\n',
            '/app/.anvil/deps/LIB/client_code/Picker.yaml': 'container: {type: ColumnPanel}\n',
            '/app/client_code/__init__.py': '',
            '/app/client_code/Home/__init__.py': home,
            '/app/client_code/Home/form_template.yaml': 'class_name: Home\ncontainer: {type: ColumnPanel}\n',
            '/app/client_code/Layout/__init__.py': 'from ._anvil_designer import LayoutTemplate\nclass Layout(LayoutTemplate): pass\n',
            '/app/client_code/Layout/form_template.yaml': 'class_name: Layout\ncontainer: {type: ColumnPanel}\nslots: {body: {template: {type: "form:Home"}}}\n',
            '/app/client_code/main.py': main,
            '/app/server_code/routes.py': server,
        } });
        try {
            const preparedDecl = (await session.query('textDocument/prepareRename', { textDocument: { uri: homeUri }, position: { line: 1, character: 7 } })).result;
            const preparedUsage = (await session.query('textDocument/prepareRename', { textDocument: { uri: mainUri }, position: { line: 4, character: 5 } })).result;
            const preparedAlias = (await session.query('textDocument/prepareRename', { textDocument: { uri: mainUri }, position: { line: 5, character: 5 } })).result;
            const preparedDep = (await session.query('textDocument/prepareRename', { textDocument: { uri: mainUri }, position: { line: 6, character: 5 } })).result;
            const fromDecl = (await session.query('textDocument/rename', { textDocument: { uri: homeUri }, position: { line: 1, character: 7 }, newName: 'Welcome' })).result;
            const fromUsage = (await session.query('textDocument/rename', { textDocument: { uri: mainUri }, position: { line: 4, character: 5 }, newName: 'Welcome' })).result;
            const fromAlias = (await session.query('textDocument/rename', { textDocument: { uri: mainUri }, position: { line: 5, character: 5 }, newName: 'View' })).result;
            return { home, main, server, preparedDecl, preparedUsage, preparedAlias, preparedDep, fromDecl, fromUsage, fromAlias };
        } finally { session.dispose(); }
    });
    assert(result.preparedDecl?.range);
    assert(result.preparedUsage?.range);
    assert(result.preparedAlias?.range);
    assert.equal(result.preparedDep, null);
    for (const edit of [result.fromDecl, result.fromUsage]) {
        const edits = suffix => edit.documentChanges.find(change => change.textDocument.uri.endsWith(suffix))?.edits ?? [];
        assert.deepEqual(edit.resourceRenames, [{ uri: 'file:///app/client_code/Home/__init__.py', oldName: 'Home', newName: 'Welcome' }]);
        assert.equal(applyEdits(result.home, edits('/Home/__init__.py')), 'from ._anvil_designer import WelcomeTemplate\nclass Welcome(WelcomeTemplate):\n    pass\n');
        assert.equal(applyEdits(result.main, edits('/main.py')), [
            'from .Welcome import Welcome',
            'from .Welcome import Welcome as Screen',
            'from Widgets.Picker import Picker',
            'from anvil import open_form',
            'a = Welcome()',
            'b = Screen()',
            'c = Picker()',
            "open_form('Welcome')",
        ].join('\n') + '\n');
        assert.equal(applyEdits(result.server, edits('/routes.py')), "from anvil.server import FormResponse\ndef handler():\n    return FormResponse('Welcome')\n");
        assert(edit.formEdits.some(field => field.formUri.endsWith('/Layout/__init__.py') && field.path.join('.') === 'slots.body.template.type' && field.after === 'form:Welcome'));
        assert(!edit.formEdits.some(field => field.path.join('.') === 'class_name'));
        assert(edit.configEdits.some(field => field.path.join('.') === 'startup_form' && field.after === 'Welcome'));
    }
    assert.equal(result.fromAlias.resourceRenames, undefined);
    assert.equal(result.fromAlias.documentChanges.length, 1);
    assert.equal(applyEdits(result.main, result.fromAlias.documentChanges[0].edits), [
        'from .Home import Home',
        'from .Home import Home as View',
        'from Widgets.Picker import Picker',
        'from anvil import open_form',
        'a = Home()',
        'b = View()',
        'c = Picker()',
        "open_form('Home')",
    ].join('\n') + '\n');
}));

test('Form resource rename succeeds without renaming an unrelated class that shares the template name', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const uri = 'file:///app/client_code/Child/__init__.py';
        const child = 'from ..Base import Base\nfrom ..Helper import ChildTemplate\nclass Child(Base):\n    helper = ChildTemplate\n';
        const helper = 'class ChildTemplate: pass\n';
        const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\n',
            '/app/client_code/__init__.py': '',
            '/app/client_code/Base/__init__.py': 'from ._anvil_designer import BaseTemplate\nclass Base(BaseTemplate): pass\n',
            '/app/client_code/Base/form_template.yaml': 'class_name: Base\ncontainer: {type: ColumnPanel}\n',
            '/app/client_code/Helper.py': helper,
            '/app/client_code/Child/__init__.py': child,
            '/app/client_code/Child/form_template.yaml': 'class_name: Child\ncontainer: {type: ColumnPanel}\n',
        } });
        try {
            const edit = (await session.query('anvil/renameResource', { uri, newName: 'Detail', sourceUris: [uri, 'file:///app/client_code/Base/__init__.py', 'file:///app/client_code/Helper.py'] })).result;
            return { child, edit };
        } finally { session.dispose(); }
    });
    const edits = result.edit.documentChanges.find(change => change.textDocument.uri.endsWith('/Child/__init__.py'))?.edits ?? [];
    assert.equal(applyEdits(result.child, edits), 'from ..Base import Base\nfrom ..Helper import ChildTemplate\nclass Detail(Base):\n    helper = ChildTemplate\n');
    assert(!result.edit.documentChanges.some(change => change.textDocument.uri.endsWith('/Helper.py')));
    assert.deepEqual(result.edit.resourceRenames, [{ uri: 'file:///app/client_code/Child/__init__.py', oldName: 'Child', newName: 'Detail' }]);
}));

test('resource rename refuses read-only dependency references including facade class uses and bare open_form', () => withBrowser(async page => {
    const errors = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const homeUri = 'file:///app/client_code/Home/__init__.py';
        const facadeUri = 'file:///app/client_code/facade.py';
        const depFile = '/app/.anvil/deps/LIB/client_code/launcher.py';
        const baseFiles = {
            '/app/anvil.yaml': 'package_name: Demo\ndependencies: [{dep_id: widget_library, resolution_hints: {app_id: LIB}}]\n',
            '/app/.anvil/dependencies.json': JSON.stringify({ roots: ['/app/.anvil/deps/LIB'], ids: { widget_library: '/app/.anvil/deps/LIB' } }),
            '/app/.anvil/deps/LIB/anvil.yaml': 'package_name: Widgets\n',
            '/app/client_code/__init__.py': '',
            '/app/client_code/facade.py': 'import Demo.Home as screen\n',
            '/app/client_code/Home/__init__.py': 'from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate): pass\n',
            '/app/client_code/Home/form_template.yaml': 'class_name: Home\ncontainer: {type: ColumnPanel}\n',
        };
        const run = async (depSource, sourceUris) => {
            const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: { ...baseFiles, [depFile]: depSource } });
            try {
                await session.query('anvil/renameResource', { uri: homeUri, newName: 'Welcome', sourceUris });
                return null;
            } catch (err) {
                return String(err);
            } finally { session.dispose(); }
        };
        const runMove = async (extraFiles, sourceUris) => {
            const session = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: { ...baseFiles, ...extraFiles } });
            try {
                await session.query('anvil/moveResource', { uri: homeUri, destination: 'Features.Home', sourceUris });
                return null;
            } catch (err) {
                return String(err);
            } finally { session.dispose(); }
        };
        return {
            directImport: await run('from Demo.Home import Home\nview = Home()\n', [homeUri, facadeUri, 'file://' + depFile]),
            facadeUse: await run('from Demo.facade import screen\nview = screen.Home()\n', [homeUri, facadeUri]),
            bareOpenForm: await run('from anvil import open_form\nopen_form("Home")\n', [homeUri, facadeUri]),
            depFormMetadataMove: await runMove({
                '/app/.anvil/deps/LIB/client_code/Launcher.py': 'from ._anvil_designer import LauncherTemplate\nclass Launcher(LauncherTemplate): pass\n',
                '/app/.anvil/deps/LIB/client_code/Launcher.yaml': 'container: {type: ColumnPanel}\ncomponents: [{name: rows, type: RepeatingPanel, properties: {item_template: Demo.Home}}]\n',
                '/app/client_code/Features/__init__.py': '',
            }, [homeUri, facadeUri]),
        };
    });
    assert.match(errors.directImport ?? '', /read-only dependency Widgets\/launcher\.py:1/);
    assert.match(errors.facadeUse ?? '', /read-only dependency Widgets\/launcher\.py:2/);
    assert.match(errors.bareOpenForm ?? '', /read-only dependency Widgets\/launcher\.py:2/);
    assert.match(errors.depFormMetadataMove ?? '', /Cannot move because read-only dependency Form Widgets\.Launcher \(rows\.properties\.item_template\) references it\./);
}));

test('moving blocks on unverifiable spaced dotted imports and vanishing implicit parent folders', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const spaced = new BrowserAnalysisSession({ rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Shop\n',
            '/app/client_code/__init__.py': '',
            '/app/client_code/Home/__init__.py': 'from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate): pass\n',
            '/app/client_code/Home/form_template.yaml': 'class_name: Home\ncontainer: {type: ColumnPanel}\n',
            '/app/client_code/Home/Sub.py': 'value = 1\n',
            '/app/client_code/Dest/__init__.py': '',
            '/app/client_code/Main.py': 'from Shop . Home . Sub import value\n',
        } });
        let spacedPlan;
        try {
            spacedPlan = (await spaced.query('anvil/moveResource', {
                uri: 'file:///app/client_code/Home/__init__.py',
                destination: 'Dest.Home',
                sourceUris: [
                    'file:///app/client_code/Home/__init__.py',
                    'file:///app/client_code/Home/Sub.py',
                    'file:///app/client_code/Dest/__init__.py',
                    'file:///app/client_code/Main.py',
                ],
            })).result;
        } finally { spaced.dispose(); }

        const implicitParent = new BrowserAnalysisSession({ rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Shop\n',
            '/app/client_code/__init__.py': '',
            '/app/client_code/Old/__init__.py': '',
            '/app/client_code/Old/Child.py': 'value = 1\n',
            '/app/client_code/Dest/__init__.py': '',
            '/app/server_code/__init__.py': '',
            '/app/server_code/api.py': 'import Shop.Old as old\nfrom Shop.Old.Child import value\n',
        } });
        let vanishingPlan;
        let relativeVanishingPlan;
        try {
            // Note: Old/__init__.py is NOT in sourceUris (implicit folder).
            vanishingPlan = (await implicitParent.query('anvil/moveResource', {
                uri: 'file:///app/client_code/Old/Child.py',
                destination: 'Dest.Child',
                sourceUris: [
                    'file:///app/client_code/Old/Child.py',
                    'file:///app/client_code/Dest/__init__.py',
                    'file:///app/server_code/api.py',
                ],
            })).result;
            await implicitParent.updateFiles({
                '/app/server_code/api.py': '',
                '/app/client_code/Old/Child.py': 'from . import __name__ as package_name\nvalue = 1\n',
            });
            relativeVanishingPlan = (await implicitParent.query('anvil/moveResource', {
                uri: 'file:///app/client_code/Old/Child.py',
                destination: 'Dest.Child',
                sourceUris: [
                    'file:///app/client_code/Old/Child.py',
                    'file:///app/client_code/Dest/__init__.py',
                    'file:///app/server_code/api.py',
                ],
            })).result;
        } finally { implicitParent.dispose(); }
        return { spacedPlan, vanishingPlan, relativeVanishingPlan };
    });
    assert.match(result.spacedPlan.pythonUpdateBlocked?.message ?? '', /Cannot verify/);
    assert.deepEqual(result.spacedPlan.edit.documentChanges, []);
    assert.match(result.vanishingPlan.pythonUpdateBlocked?.message ?? '', /implicit folder/);
    assert.deepEqual(result.vanishingPlan.edit.documentChanges, []);
    assert.match(result.relativeVanishingPlan.pythonUpdateBlocked?.message ?? '', /implicit folder/);
    assert.deepEqual(result.relativeVanishingPlan.edit.documentChanges, []);
}));

test('Form template rename anchors to exact generated declaration across sibling aliases, facades and encoded roots', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        // 1. Sibling file-Form alias + occupied WelcomeTemplate class must not be touched or rejected.
        const siblingSession = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\n',
            '/app/client_code/__init__.py': '',
            '/app/client_code/Other.py': 'from ._anvil_designer import OtherTemplate\nclass Other(OtherTemplate): pass\n',
            '/app/client_code/Other.yaml': 'container: {type: ColumnPanel}\n',
            '/app/client_code/Home.py': 'from ._anvil_designer import OtherTemplate as HomeTemplate\nclass WelcomeTemplate: pass\nclass Home(HomeTemplate): pass\n',
            '/app/client_code/Home.yaml': 'container: {type: ColumnPanel}\n',
        } });
        let siblingEdit;
        try {
            siblingEdit = (await siblingSession.query('anvil/renameResource', {
                uri: 'file:///app/client_code/Home.py',
                newName: 'Welcome',
                sourceUris: ['file:///app/client_code/Home.py', 'file:///app/client_code/Other.py'],
            })).result;
        } finally { siblingSession.dispose(); }

        // 2. Facade importing HomeTemplate under another alias updates its imported template name.
        const facadeSession = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Demo\n',
            '/app/client_code/__init__.py': '',
            '/app/client_code/facade.py': 'from .Home._anvil_designer import HomeTemplate as Base\n',
            '/app/client_code/Home/__init__.py': 'from ..facade import Base\nclass Home(Base): pass\n',
            '/app/client_code/Home/form_template.yaml': 'class_name: Home\ncontainer: {type: ColumnPanel}\n',
        } });
        let facadeEdit;
        try {
            facadeEdit = (await facadeSession.query('anvil/renameResource', {
                uri: 'file:///app/client_code/Home/__init__.py',
                newName: 'Welcome',
                sourceUris: ['file:///app/client_code/Home/__init__.py', 'file:///app/client_code/facade.py'],
            })).result;
        } finally { facadeSession.dispose(); }

        // 3. Encoded root URI containing `#` resolves rename, open_form calls, and moves.
        const encodedSession = new BrowserAnalysisSession({ workerUrl: '/worker.mjs', rootUri: 'file:///app%23demo', files: {
            '/app#demo/anvil.yaml': 'package_name: Demo\n',
            '/app#demo/client_code/__init__.py': '',
            '/app#demo/client_code/Dest/__init__.py': '',
            '/app#demo/client_code/Home.py': 'from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate): pass\n',
            '/app#demo/client_code/Home.yaml': 'container: {type: ColumnPanel}\n',
            '/app#demo/client_code/Main.py': 'from anvil import open_form\nopen_form("Home")\n',
        } });
        let encodedEdit;
        let encodedMove;
        try {
            const encodedUris = ['file:///app%23demo/client_code/Home.py', 'file:///app%23demo/client_code/Main.py'];
            encodedEdit = (await encodedSession.query('anvil/renameResource', {
                uri: 'file:///app%23demo/client_code/Home.py',
                newName: 'Welcome',
                sourceUris: encodedUris,
            })).result;
            encodedMove = (await encodedSession.query('anvil/moveResource', {
                uri: 'file:///app%23demo/client_code/Home.py',
                destination: 'Dest.Home',
                sourceUris: encodedUris,
            })).result;
        } finally { encodedSession.dispose(); }
        return { siblingEdit, facadeEdit, encodedEdit, encodedMove };
    });
    const siblingEdits = result.siblingEdit.documentChanges.find(change => change.textDocument.uri.endsWith('/Home.py'))?.edits ?? [];
    assert.equal(
        applyEdits('from ._anvil_designer import OtherTemplate as HomeTemplate\nclass WelcomeTemplate: pass\nclass Home(HomeTemplate): pass\n', siblingEdits),
        'from ._anvil_designer import OtherTemplate as HomeTemplate\nclass WelcomeTemplate: pass\nclass Welcome(HomeTemplate): pass\n',
    );
    const facadeEdits = result.facadeEdit.documentChanges.find(change => change.textDocument.uri.endsWith('/facade.py'))?.edits ?? [];
    assert.equal(
        applyEdits('from .Home._anvil_designer import HomeTemplate as Base\n', facadeEdits),
        'from .Welcome._anvil_designer import WelcomeTemplate as Base\n',
    );
    const encodedEdits = result.encodedEdit.documentChanges.find(change => change.textDocument.uri.endsWith('/Home.py'))?.edits ?? [];
    assert.equal(
        applyEdits('from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate): pass\n', encodedEdits),
        'from ._anvil_designer import WelcomeTemplate\nclass Welcome(WelcomeTemplate): pass\n',
    );
    const encodedCallEdits = result.encodedEdit.documentChanges.find(change => change.textDocument.uri.endsWith('/Main.py'))?.edits ?? [];
    assert.equal(
        applyEdits('from anvil import open_form\nopen_form("Home")\n', encodedCallEdits),
        'from anvil import open_form\nopen_form("Welcome")\n',
    );
    assert.equal(result.encodedMove.pythonUpdateBlocked, undefined);
    const encodedMoveEdits = result.encodedMove.edit.documentChanges.find(change => change.textDocument.uri.endsWith('/Home.py'))?.edits ?? [];
    assert.equal(
        applyEdits('from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate): pass\n', encodedMoveEdits),
        'from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate): pass\n',
    );
    const encodedMoveMainEdits = result.encodedMove.edit.documentChanges.find(change => change.textDocument.uri.endsWith('/Main.py'))?.edits ?? [];
    assert.equal(
        applyEdits('from anvil import open_form\nopen_form("Home")\n', encodedMoveMainEdits),
        'from anvil import open_form\nopen_form("Dest.Home")\n',
    );
}));
