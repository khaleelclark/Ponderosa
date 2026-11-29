export const secondaryAction = {
 minHeight:44,
 bgcolor:'action.selected',
 color:'text.primary',
 '&:hover':{bgcolor:'action.focus'},
 '&.Mui-focusVisible':{outline:'2px solid',outlineColor:'primary.main',outlineOffset:2},
 '&.Mui-disabled':{bgcolor:'action.hover',color:'text.disabled'},
} as const;
