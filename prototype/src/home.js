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
 view.innerHTML=`<div class="lex-home">
  <section class="lex-intro">
   <div>
    <h1>Explore Provincetown’s rules</h1>
    <p>Lex helps you find a local rule, follow the sections it cites and see how a change in wording could affect everyday decisions.</p>
    <a class="btn primary wb-button" data-kind="primary" href="#catalog">@book-open@ Open the Library @arrow-right@</a>
   </div>
   LEX_HARBOR
  </section>
  <div class="home-links">
   <a class="panel" href="#catalog">
    <h2>@book-open@ Library @arrow-right@</h2>
    <p>Search four collections of bylaws and regulations. Check the source PDF and copy a citation that links back to the exact passage.</p>
   </a>
   <a class="panel" href="#review">
    <h2>@git-compare@ Review @arrow-right@</h2>
    <p>Compare an example amendment with the original text. See when an idle fee would apply if an EV charging grace period doubled.</p>
   </a>
   <a class="panel" href="#lab">
    <h2>@flask-conical@ Rule Lab @arrow-right@</h2>
    <p>Try the same catch under two readings of a shellfish rule. Change the number of quahogs or split them between containers.</p>
   </a>
  </div>
  <section class="home-model">
   <div>
    <h2>What is computational law?</h2>
    <p>Computational law turns a reading of a rule into precise steps a computer can follow. Testing the same facts under different readings shows where the wording matters.</p>
    <h3>How Lean 4 helps</h3>
    <p><a class="link" href="https://lean-lang.org/" target="_blank" rel="noopener">Lean 4 @arrow-up-right@</a> is a programming language and proof assistant. It can check a mathematical proof that a result holds for every case covered by a model.</p>
    <p>That check depends on the assumptions people put into the model. Deciding which interpretation applies remains a human judgment.</p>
   </div>
   <div class="home-example">
    <h3>Why does the twentieth quahog matter?</h3>
    <p>Imagine one container with a single undersized quahog. One reading allows none. The other allows up to 5%.</p>
    <table>
     <thead><tr><th scope="col">Catch</th><th scope="col">Strict</th><th scope="col">5% tolerance</th></tr></thead>
     <tbody>
      <tr><th scope="row">1 of 19</th><td>Fail</td><td>Fail</td></tr>
      <tr><th scope="row">1 of 20</th><td>Fail</td><td><strong>Pass</strong></td></tr>
     </tbody>
    </table>
    <p>One in twenty is exactly 5%. In the Lex pilot, Lean checked a proof that the two size tests always agree for containers holding 1 to 19 quahogs.</p>
    <a class="link row" href="#lab">Try it in Rule Lab @arrow-right@</a>
   </div>
  </section>
  <p class="muted home-note">Lex uses archived editions and unreviewed text. Check the current official source before relying on a passage.</p>
 </div>`
}
