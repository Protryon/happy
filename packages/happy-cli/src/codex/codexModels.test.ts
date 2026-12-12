import { describe, expect, it } from 'vitest';

import type { CodexModel } from './codexAppServerTypes';
import { codexModelOptions } from './codexModels';

function model(overrides: Partial<CodexModel>): CodexModel {
    return {
        id: 'gpt-6.3-astra',
        model: 'gpt-6.3-astra',
        displayName: 'GPT-6.3-Astra',
        description: 'Our most capable and intuitive model.',
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
            .map((reasoningEffort) => ({ reasoningEffort, description: '' })),
        ...overrides,
    };
}

describe('codexModelOptions', () => {
    it('lists each visible model with its efforts, in Codex order', () => {
        const options = codexModelOptions([
            model({}),
            model({ id: 'daybreak', model: 'gpt-daybreak-blue-latest', displayName: 'Daybreak Blue', hidden: true }),
            model({
                id: 'gpt-6-luna',
                model: 'gpt-6-luna',
                displayName: 'GPT-6-Luna',
                description: '',
                defaultReasoningEffort: 'medium',
                supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }],
            }),
        ]);

        expect(options).toEqual([
            {
                id: 'gpt-6.3-astra',
                name: 'GPT-6.3 Astra',
                description: 'Our most capable and intuitive model.',
                efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
                defaultEffort: 'low',
            },
            { id: 'gpt-6-luna', name: 'GPT-6 Luna', efforts: ['low'], defaultEffort: 'medium' },
        ]);
    });

    it('keeps names that already use spaces', () => {
        expect(codexModelOptions([model({ displayName: 'GPT-6.1 Terra' })])[0].name).toBe('GPT-6.1 Terra');
        expect(codexModelOptions([model({ displayName: 'GPT-5.5' })])[0].name).toBe('GPT-5.5');
    });
});
