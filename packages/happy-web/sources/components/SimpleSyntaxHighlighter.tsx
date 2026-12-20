import * as React from 'react';
import { View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { detectLanguage } from './diff/engine/language';
import { SyntaxText } from './SyntaxText';

interface SimpleSyntaxHighlighterProps {
    code: string;
    language: string | null;
    selectable: boolean;
}

// Stream plain text immediately. The diff worker handles coloring off the UI
// thread, with the same limits on line length, block size and span count.
export const SimpleSyntaxHighlighter = React.memo(function SimpleSyntaxHighlighter({
    code, language, selectable,
}: SimpleSyntaxHighlighterProps) {
    const { theme } = useUnistyles();
    const label = language?.trim().split(/\s+/, 1)[0].toLowerCase();
    const grammar = label ? detectLanguage('code.' + label) ?? label : null;

    return (
        <View>
            <SyntaxText
                code={code}
                language={grammar}
                selectable={selectable}
                showWhilePending
                style={{ fontFamily: Typography.mono().fontFamily, color: theme.colors.text, fontSize: 14, lineHeight: 20 }}
            />
        </View>
    );
});
