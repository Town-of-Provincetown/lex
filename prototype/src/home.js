// Public introduction. The interactive size calculations live in Rule Lab.
function lexHome(){
 syncReader=null
 activeBlock=null
 trail=[]
 restore=null
 lastResult=''
 if(modal.open)modal.close()
 input.value=''
 input.setAttribute('aria-label','Search all four collections')
 $('#search-status').textContent=''
 if(!view.querySelector('.lex-home'))view.innerHTML=`HOME_MARKUP`
}
