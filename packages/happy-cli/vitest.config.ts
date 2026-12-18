import { defineConfig } from 'vitest/config'
import { resolve } from 'node:path'

export default defineConfig({
    test: {
        globals: false,
        environment: 'node',
        globalSetup: ['./src/test-setup.ts'],
        projects: [
            {
                extends: true,
                test: {
                    name: 'unit',
                    include: ['src/**/*.test.ts', 'scripts/**/*.test.ts'],
                    exclude: ['src/**/*.integration.test.ts'],
                    sequence: {
                        groupOrder: 0,
                    },
                },
            },
            {
                extends: true,
                test: {
                    name: 'integration-sandbox',
                    fileParallelism: false,
                    maxWorkers: 1,
                    minWorkers: 1,
                    testTimeout: 60_000,
                    include: [
                        'src/sandbox/network.integration.test.ts',
                    ],
                    sequence: {
                        groupOrder: 1,
                    },
                },
            },
            {
                extends: true,
                test: {
                    name: 'integration-plan-mode',
                    fileParallelism: false,
                    hookTimeout: 120_000,
                    maxWorkers: 1,
                    minWorkers: 1,
                    testTimeout: 180_000,
                    include: [
                        'src/claude/planMode.integration.test.ts',
                    ],
                    sequence: {
                        groupOrder: 1,
                    },
                },
            },
        ],
        coverage: {
            provider: 'v8',
            reporter: ['text', 'json', 'html'],
            exclude: [
                'node_modules/**',
                'dist/**',
                '**/*.d.ts',
                '**/*.config.*',
                '**/mockData/**',
            ],
        },
    },
    resolve: {
        alias: {
            '@': resolve('./src'),
        },
    },
})
