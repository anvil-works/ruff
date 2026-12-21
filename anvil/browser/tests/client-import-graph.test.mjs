import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withBrowser } from './browser.mjs';

test('client graph distinguishes startup, function-local and type-only dependencies', () => withBrowser(async page => {
    const graph = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const session = new BrowserAnalysisSession({ rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Main\nstartup: {type: module, module: start}\n',
            '/app/client_code/__init__.py': '',
            '/app/client_code/start.py': [
                'from typing import TYPE_CHECKING',
                'import math as m, re',
                'from anvil import open_form as show',
                'if TYPE_CHECKING:',
                '    import decimal',
                '    from . import hints',
                'show("Home")',
                'def click():',
                '    import random',
                '    from . import helpers',
                '    show("Settings")',
            ].join('\n'),
            '/app/client_code/Home.py': 'from . import shared\nclass Home: pass',
            '/app/client_code/Home.yaml': 'class_name: Home\ncontainer: {type: ColumnPanel}',
            '/app/client_code/Settings.py': 'class Settings: pass',
            '/app/client_code/Settings.yaml': 'class_name: Settings\ncontainer: {type: ColumnPanel}',
            '/app/client_code/helpers.py': 'value = 1',
            '/app/client_code/hints.py': 'value = 2',
            '/app/client_code/shared.py': 'value = 3',
            '/app/server_code/server.py': 'from . import hints',
        } });
        try {
            return (await session.query('anvil/getClientImportGraph', {})).result;
        } finally { session.dispose(); }
    });
    assert.deepEqual(graph.startup, ['Main.Home', 'Main.shared', 'Main.start']);
    assert.deepEqual(graph.modules['Main.start'], {
        eager: ['Main.Home'], deferred: ['Main.Settings', 'Main.helpers'], stdlib: ['math', 're', 'typing'],
    });
    assert(!('Main.server' in graph.modules));
}));

test('a Form brings in its dependency components, package initialisers and client init modules', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const lib = '/app/.anvil/deps/LIB';
        const uri = 'file:///app/client_code/Home/__init__.py';
        const session = new BrowserAnalysisSession({ rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Main\nstartup_form: Home\ndependencies: [{dep_id: widgets, resolution_hints: {app_id: LIB}}]',
            '/app/client_code/__init__.py': '',
            [new URL(uri).pathname]: 'from ._anvil_designer import HomeTemplate\nclass Home(HomeTemplate): pass',
            '/app/client_code/Home/form_template.yaml': 'container: {type: ColumnPanel}\ncomponents: [{type: "form:widgets:Editor", name: editor}, {type: RepeatingPanel, name: panel, properties: {item_template: Row}}]',
            '/app/client_code/Row.py': 'class Row: pass',
            '/app/client_code/Row.yaml': 'class_name: Row\ncontainer: {type: FlowPanel}',
            '/app/client_code/Other.py': 'class Other: pass',
            '/app/client_code/Other.yaml': 'class_name: Other\ncontainer: {type: ColumnPanel}',
            [lib + '/anvil.yaml']: 'package_name: Widgets\nclient_init_module: register',
            [lib + '/client_code/__init__.py']: '',
            [lib + '/client_code/register.py']: 'enabled = True',
            [lib + '/client_code/Editor/__init__.py']: 'from ..utils.format import text\nclass Editor: pass',
            [lib + '/client_code/Editor/form_template.yaml']: 'container: {type: ColumnPanel}',
            [lib + '/client_code/utils/__init__.py']: 'from .. import register',
            [lib + '/client_code/utils/format.py']: 'text = "hello"',
        } });
        try {
            const graph = async () => (await session.query('anvil/getClientImportGraph', {})).result;
            const before = await graph();
            await session.changeDocument(uri, 'from anvil import open_form\nopen_form(input())');
            const dynamic = await graph();
            await session.changeDocument(uri, 'from anvil import open_form\nopen_form("Other")');
            return [before.startup, dynamic.startup, (await graph()).startup];
        } finally { session.dispose(); }
    });
    const startup = ['Main.Home', 'Main.Row', 'Widgets.Editor', 'Widgets.register', 'Widgets.utils', 'Widgets.utils.format'];
    assert.deepEqual(result, [startup, startup, [...startup, 'Main.Other'].sort()]);
}));

test('a routed HTML Form can reference a component exported by a Python module', () => withBrowser(async page => {
    const graph = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const session = new BrowserAnalysisSession({ rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Main\nstartup: {type: module, module: start}',
            '/app/client_code/__init__.py': '',
            '/app/client_code/start.py': 'from anvil import open_form\nopen_form(input())',
            '/app/client_code/Home/__init__.py': 'class Home: pass',
            '/app/client_code/Home/form_template.html': '<anvil-component type="Main.Tabs" name="tabs"></anvil-component>',
            '/app/client_code/Tabs.py': 'from .RealTabs import RealTabs as Tabs',
            '/app/client_code/RealTabs/__init__.py': 'class RealTabs: pass',
            '/app/client_code/RealTabs/form_template.yaml': 'container: {type: ColumnPanel}',
        } });
        try {
            return (await session.query('anvil/getClientImportGraph', { entryPoints: ['Main.Home'] })).result;
        } finally { session.dispose(); }
    });
    assert.deepEqual(graph.modules['Main.Home'].eager, ['Main.Tabs']);
    assert.deepEqual(graph.startup, ['Main.Home', 'Main.RealTabs', 'Main.Tabs', 'Main.start']);
}));

test('startup follows Form constructor calls through a designer component but skips its click handler', () => withBrowser(async page => {
    const startup = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const session = new BrowserAnalysisSession({ rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Main\nstartup: {type: module, module: start}',
            '/app/client_code/__init__.py': '',
            '/app/client_code/start.py': 'from anvil import open_form\nopen_form(input())',
            '/app/client_code/Home/__init__.py': [
                'from ._anvil_designer import HomeTemplate',
                'class Home(HomeTemplate):',
                '    def __init__(self):',
                '        self.init_components()',
                '        self.content.set_page()',
            ].join('\n'),
            '/app/client_code/Home/form_template.html': '<anvil-component type="Main.Guide" name="content"></anvil-component>',
            '/app/client_code/Guide/__init__.py': [
                'from ._anvil_designer import GuideTemplate',
                'class Guide(GuideTemplate):',
                '    def set_page(self):',
                '        self.example()',
                '    def example(self):',
                '        from .. import picker',
                '    def click(self):',
                '        from .. import settings',
            ].join('\n'),
            '/app/client_code/Guide/form_template.html': '<div></div>',
            '/app/client_code/picker.py': 'from . import options',
            '/app/client_code/options.py': 'items = []',
            '/app/client_code/settings.py': 'enabled = True',
        } });
        try {
            const query = async params => (await session.query('anvil/getClientImportGraph', params)).result.startup;
            const entryPoints = ['Main.Home'];
            return [
                await query({ followConstructors: true }),
                await query({ entryPoints }),
                await query({ entryPoints, followConstructors: true }),
            ];
        } finally { session.dispose(); }
    });
    assert.deepEqual(startup, [
        ['Main.start'],
        ['Main.Guide', 'Main.Home', 'Main.start'],
        ['Main.Guide', 'Main.Home', 'Main.options', 'Main.picker', 'Main.start'],
    ]);
}));

test('startup tracing follows helpers called at module scope but skips registered callbacks', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const session = new BrowserAnalysisSession({ rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Main\nstartup: {type: module, module: start}',
            '/app/client_code/__init__.py': '',
            '/app/client_code/start.py': [
                'from .actions import install, open_search',
                'install(open_search)',
            ].join('\n'),
            '/app/client_code/actions.py': [
                'def install(callback):',
                '    import math',
                '    from . import shortcuts',
                '    shortcuts.register(callback)',
                'def open_search():',
                '    from . import dialog',
            ].join('\n'),
            '/app/client_code/shortcuts.py': 'def register(callback): pass',
            '/app/client_code/dialog.py': 'class Dialog: pass',
        } });
        try {
            const query = async params => (await session.query('anvil/getClientImportGraph', params)).result;
            return [await query({}), await query({ followConstructors: true })];
        } finally { session.dispose(); }
    });
    const [ordinary, traced] = result;
    assert.deepEqual(ordinary.startup, ['Main.actions', 'Main.start']);
    assert.deepEqual(traced.startup, ['Main.actions', 'Main.shortcuts', 'Main.start']);
    assert.deepEqual(traced.modules, ordinary.modules);
    assert.deepEqual(traced.startupImports, {
        'Main.actions': { eager: ['Main.shortcuts'], stdlib: ['math'] },
    });
}));

test('startup DatePickers come from constructed Forms and calls resolved to Anvil', () => withBrowser(async page => {
    const result = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const session = new BrowserAnalysisSession({ rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Main\nstartup_form: Home',
            '/app/client_code/__init__.py': '',
            '/app/client_code/Home.py': [
                'from anvil import DatePicker as Calendar',
                'from . import Other',
                'class DatePicker: pass',
                'class Home:',
                '    def __init__(self):',
                '        self.start = Calendar()',
                '        self.local = DatePicker()',
                '    def click(self):',
                '        self.end = Calendar()',
            ].join('\n'),
            '/app/client_code/Home.yaml': 'class_name: Home\ncontainer: {type: ColumnPanel}\ncomponents: [{type: DatePicker, name: deadline}]',
            '/app/client_code/Other.py': 'class Other: pass',
            '/app/client_code/Other.yaml': 'class_name: Other\ncontainer: {type: ColumnPanel}\ncomponents: [{type: DatePicker, name: later}]',
        } });
        try {
            return (await session.query('anvil/getClientImportGraph', { followConstructors: true })).result;
        } finally { session.dispose(); }
    });
    assert(result.startup.includes('Main.Other'));
    assert.deepEqual(result.startupComponents, [
        { module: 'Main.Home', component: 'anvil.DatePicker', field: 'deadline' },
        { module: 'Main.Home', component: 'anvil.DatePicker', line: 6 },
    ]);
}));

test('only constructing a Form brings its template children and their constructors into startup', () => withBrowser(async page => {
    const { imported, registered, instance, named } = await page.evaluate(async () => {
        const { BrowserAnalysisSession } = await import('/session.mjs');
        const session = new BrowserAnalysisSession({ rootUri: 'file:///app', files: {
            '/app/anvil.yaml': 'package_name: Main\nstartup: {type: module, module: start}',
            '/app/client_code/__init__.py': '',
            '/app/client_code/start.py': '',
            '/app/client_code/Home.py': 'class Home: pass',
            '/app/client_code/Home.yaml': 'class_name: Home\ncontainer: {type: "form:Base"}\ncomponents: [{type: "form:Child", name: child}]',
            '/app/client_code/Base.py': 'class Base: pass',
            '/app/client_code/Base.yaml': 'class_name: Base\ncontainer: {type: ColumnPanel}',
            '/app/client_code/Child.py': 'class Child:\n    def __init__(self):\n        import math',
            '/app/client_code/Child.yaml': 'class_name: Child\ncontainer: {type: ColumnPanel}\ncomponents: [{type: DatePicker, name: deadline}]',
        } });
        try {
            const trace = async statement => {
                const source = 'from anvil import open_form, Button\nfrom .Home import Home as Landing\n' + statement;
                await session.changeDocument('file:///app/client_code/start.py', source);
                return (await session.query('anvil/getClientImportGraph', { followConstructors: true })).result;
            };
            return {
                imported: await trace(''),
                registered: await trace('Button().set_event_handler("click", lambda **e: open_form("Home"))'),
                instance: await trace('open_form(Landing())'),
                named: await trace('open_form("Home")'),
            };
        } finally { session.dispose(); }
    });
    for (const graph of [imported, registered]) {
        assert.deepEqual(graph.startup, ['Main.Base', 'Main.Home', 'Main.start']);
        assert.deepEqual(graph.startupComponents, []);
        assert.deepEqual(graph.startupImports, {});
    }
    for (const graph of [instance, named]) {
        assert.deepEqual(graph.startup, ['Main.Base', 'Main.Child', 'Main.Home', 'Main.start']);
        assert.deepEqual(graph.startupComponents, [{ module: 'Main.Child', component: 'anvil.DatePicker', field: 'deadline' }]);
        assert.deepEqual(graph.startupImports['Main.Child'].stdlib, ['math']);
    }
}));
